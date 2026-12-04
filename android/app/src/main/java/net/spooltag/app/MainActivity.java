package net.spooltag.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.nfc.NfcAdapter;
import android.nfc.Tag;
import android.nfc.TagLostException;
import android.nfc.tech.NfcA;
import android.os.Build;
import android.os.Bundle;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.provider.Settings;
import android.text.InputType;
import android.view.View;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;

import org.json.JSONObject;

import java.io.IOException;
import java.util.Iterator;
import java.util.TreeMap;

/**
 * SpoolTag: a WebView around the self-hosted SpoolTag web app, plus a native NFC
 * bridge (window.SpoolTagNative) so the page can read and write raw NTAG pages,
 * which Web NFC cannot do. All tag-format logic lives in the web app; this side
 * only moves bytes, so the APK rarely needs rebuilding.
 */
public class MainActivity extends Activity implements NfcAdapter.ReaderCallback {
    private static final String URL_HINT = "https://your-server.your-tailnet.ts.net/";
    private static final int FIRST_PAGE = 4, LAST_PAGE = 39; // ACE data lives in 4..31

    private WebView web;
    private NfcAdapter nfc;
    private SharedPreferences prefs;
    private volatile String allowedHost = "";   // bridge only answers pages from this host
    private volatile Pending pending;          // request from the page waiting for a tag

    private static final class Pending {
        final String reqId; final String mode; final TreeMap<Integer, byte[]> pages; final boolean force;
        Pending(String reqId, String mode, TreeMap<Integer, byte[]> pages, boolean force) {
            this.reqId = reqId; this.mode = mode; this.pages = pages; this.force = force;
        }
    }

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        prefs = getSharedPreferences("spooltag", MODE_PRIVATE);
        nfc = NfcAdapter.getDefaultAdapter(this);

        web = new WebView(this);
        setContentView(web);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        web.setWebChromeClient(new WebChromeClient());
        web.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                Uri u = Uri.parse(url);
                Uri home = Uri.parse(baseUrl());
                allowedHost = (u.getHost() != null && u.getHost().equals(home.getHost())) ? u.getHost() : "";
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                Uri u = req.getUrl();
                if (u.getHost() != null && u.getHost().equals(Uri.parse(baseUrl()).getHost())) return false;
                try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (Exception ignored) { }
                return true; // other sites open in the browser, never inside the bridge-enabled WebView
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError err) {
                if (req.isForMainFrame()) showOffline(String.valueOf(err.getDescription()));
            }
        });
        web.addJavascriptInterface(new Bridge(), "SpoolTagNative");
        if (baseUrl().isEmpty()) openSettings(); // first launch: ask for the server
        else web.loadUrl(baseUrl());
    }

    private String baseUrl() { return prefs.getString("url", ""); }

    private void showOffline(String why) {
        allowedHost = "";
        String html = "<html><body style='font-family:sans-serif;padding:24px;background:#111317;color:#eee'>"
                + "<h2>Can't reach SpoolTag</h2><p>" + android.text.TextUtils.htmlEncode(baseUrl()) + "</p>"
                + "<p style='color:#9aa3b2'>" + android.text.TextUtils.htmlEncode(why) + "</p>"
                + "<p style='color:#9aa3b2'>Is Tailscale connected on this phone?</p>"
                + "<p><a style='color:#ff7a2e' href='spooltag://retry'>Retry</a> &nbsp; "
                + "<a style='color:#ff7a2e' href='spooltag://settings'>Change server</a></p></body></html>";
        web.loadDataWithBaseURL("spooltag://offline", html, "text/html", "utf-8", null);
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                String u = req.getUrl().toString();
                if (u.equals("spooltag://settings")) { openSettings(); return true; }
                if (u.equals("spooltag://retry")) { recreate(); return true; }
                return true;
            }
        });
    }

    private void openSettings() {
        final EditText input = new EditText(this);
        input.setInputType(InputType.TYPE_TEXT_VARIATION_URI);
        input.setText(baseUrl());
        input.setHint(URL_HINT);
        new AlertDialog.Builder(this)
                .setTitle("SpoolTag server")
                .setMessage("Address of your SpoolTag web app (HTTPS, e.g. via Tailscale serve)")
                .setView(input)
                .setPositiveButton("Save", (d, w) -> {
                    String u = input.getText().toString().trim();
                    if (u.isEmpty()) { if (baseUrl().isEmpty()) openSettings(); return; }
                    if (!u.contains("://")) u = "https://" + u;
                    if (!u.endsWith("/")) u += "/";
                    prefs.edit().putString("url", u).apply();
                    recreate();
                })
                .setNeutralButton("NFC settings", (d, w) -> startActivity(new Intent(Settings.ACTION_NFC_SETTINGS)))
                .setNegativeButton("Cancel", (d, w) -> { if (baseUrl().isEmpty()) finish(); })
                .setCancelable(!baseUrl().isEmpty())
                .show();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (nfc != null && nfc.isEnabled()) {
            Bundle opts = new Bundle();
            opts.putInt(NfcAdapter.EXTRA_READER_PRESENCE_CHECK_DELAY, 250);
            // Reader mode while the app is open: every tap comes here (no system "new tag" popups).
            nfc.enableReaderMode(this, this,
                    NfcAdapter.FLAG_READER_NFC_A | NfcAdapter.FLAG_READER_SKIP_NDEF_CHECK | NfcAdapter.FLAG_READER_NO_PLATFORM_SOUNDS,
                    opts);
        }
    }

    @Override
    protected void onPause() {
        super.onPause();
        if (nfc != null) nfc.disableReaderMode(this);
    }

    @Override
    public void onBackPressed() {
        if (web.canGoBack()) web.goBack(); else super.onBackPressed();
    }

    // ---------------- NFC ----------------

    @Override
    public void onTagDiscovered(Tag tag) {
        Pending p = pending;
        JSONObject out = new JSONObject();
        NfcA a = NfcA.get(tag);
        try {
            if (p != null) out.put("reqId", p.reqId);
            if (a == null) throw new IOException("Not an NFC-A tag (ACE tags are NTAG21x)");
            out.put("uid", hex(tag.getId()));
            a.connect();
            a.setTimeout(600);
            String type = chipType(a);
            out.put("type", type);
            if (p != null && "write".equals(p.mode)) {
                if (!p.force) {
                    // Don't silently overwrite a tag that already carries a non-SpoolTag ACE SKU
                    // (e.g. a factory Anycubic tag); the page asks the user and retries with force.
                    String sku = existingAceSku(a);
                    if (sku != null && !sku.isEmpty() && !sku.toUpperCase().startsWith("SM"))
                        throw new IOException("FACTORY_SKU:" + sku);
                }
                for (java.util.Map.Entry<Integer, byte[]> e : p.pages.entrySet()) {
                    int page = e.getKey();
                    if (page < FIRST_PAGE || page > 39) throw new IOException("Refusing to write page " + page);
                    byte[] d = e.getValue();
                    a.transceive(new byte[]{(byte) 0xA2, (byte) page, d[0], d[1], d[2], d[3]});
                }
            }
            JSONObject pages = new JSONObject();
            for (int page = FIRST_PAGE; page <= LAST_PAGE; page += 4) {
                byte[] r;
                try {
                    r = a.transceive(new byte[]{0x30, (byte) page}); // READ returns 4 pages
                } catch (IOException e) {
                    // Some factory chips refuse reads beyond the ACE data; that's enough to work with.
                    if (page > 31) break;
                    throw e;
                }
                for (int i = 0; i < 4 && (i * 4 + 4) <= r.length; i++) {
                    byte[] pg = new byte[4];
                    System.arraycopy(r, i * 4, pg, 0, 4);
                    pages.put(String.valueOf(page + i), hex(pg));
                }
            }
            out.put("pages", pages);
            if (p != null && "write".equals(p.mode)) {
                for (java.util.Map.Entry<Integer, byte[]> e : p.pages.entrySet()) {
                    if (!hex(e.getValue()).equals(pages.optString(String.valueOf(e.getKey()))))
                        throw new IOException("Verify failed on page " + e.getKey() + " (tag locked or password-protected?)");
                }
            }
            out.put("ok", true);
            buzz(40);
        } catch (TagLostException e) {
            put(out, "ok", false); put(out, "error", "Tag moved away — hold it still");
        } catch (Exception e) {
            put(out, "ok", false); put(out, "error", e.getMessage() == null ? e.toString() : e.getMessage());
            buzz(250);
        } finally {
            try { if (a != null) a.close(); } catch (IOException ignored) { }
        }
        if (p != null && out.optBoolean("ok")) pending = null;
        final String js = (p != null ? "window.SpoolTagNfc&&SpoolTagNfc._result(" : "window.SpoolTagNfc&&SpoolTagNfc._scan(")
                + JSONObject.quote(out.toString()) + ")";
        runOnUiThread(() -> web.evaluateJavascript(js, null));
    }

    /** SKU already on an ACE-format tag (pages 5-8), or null if the tag isn't ACE-formatted. */
    private static String existingAceSku(NfcA a) throws IOException {
        byte[] r = a.transceive(new byte[]{0x30, 4}); // pages 4..7
        byte[] r2 = a.transceive(new byte[]{0x30, 8}); // pages 8..11
        if (r.length < 16 || r2.length < 4) return null;
        if (r[0] != 0x7B || r[2] != 0x65) return null;
        StringBuilder sb = new StringBuilder();
        for (int i = 4; i < 20; i++) {
            byte b = i < 16 ? r[i] : r2[i - 16];
            if (b >= 0x20 && b <= 0x7E) sb.append((char) b);
        }
        return sb.toString().trim();
    }

    /** NTAG213/215/216 via GET_VERSION; Ultralight C does not answer it. */
    private String chipType(NfcA a) {
        try {
            byte[] v = a.transceive(new byte[]{0x60});
            if (v != null && v.length >= 8 && v[2] == 0x04) {
                switch (v[6]) {
                    case 0x0F: return "NTAG213";
                    case 0x11: return "NTAG215";
                    case 0x13: return "NTAG216";
                    default: return "NTAG (size " + (v[6] & 0xff) + ")";
                }
            }
            return "unknown";
        } catch (IOException e) {
            // tag NAKs GET_VERSION and drops the session: reconnect
            try { a.close(); a.connect(); } catch (IOException ignored) { }
            return "Ultralight C / other";
        }
    }

    private void buzz(int ms) {
        try {
            Vibrator v = (Vibrator) getSystemService(Context.VIBRATOR_SERVICE);
            if (v == null) return;
            if (Build.VERSION.SDK_INT >= 26) v.vibrate(VibrationEffect.createOneShot(ms, VibrationEffect.DEFAULT_AMPLITUDE));
            else v.vibrate(ms);
        } catch (Exception ignored) { }
    }

    private static void put(JSONObject o, String k, Object v) { try { o.put(k, v); } catch (Exception ignored) { } }

    private static String hex(byte[] b) {
        StringBuilder sb = new StringBuilder();
        for (byte x : b) sb.append(String.format("%02X", x));
        return sb.toString();
    }

    private static byte[] unhex(String s) {
        byte[] out = new byte[s.length() / 2];
        for (int i = 0; i < out.length; i++) out[i] = (byte) Integer.parseInt(s.substring(i * 2, i * 2 + 2), 16);
        return out;
    }

    // ---------------- JS bridge ----------------

    private final class Bridge {
        private boolean trusted() { return !allowedHost.isEmpty(); }

        @JavascriptInterface
        public String info() {
            JSONObject o = new JSONObject();
            put(o, "available", nfc != null);
            put(o, "enabled", nfc != null && nfc.isEnabled());
            put(o, "version", BuildConfig.VERSION_NAME);
            return o.toString();
        }

        @JavascriptInterface
        public void read(String reqId) {
            if (!trusted()) return;
            pending = new Pending(reqId, "read", null, false);
        }

        @JavascriptInterface
        public void write(String reqId, String pagesJson) {
            if (!trusted()) return;
            try {
                JSONObject o = new JSONObject(pagesJson);
                TreeMap<Integer, byte[]> pages = new TreeMap<>();
                boolean force = o.optBoolean("force", false);
                for (Iterator<String> it = o.keys(); it.hasNext(); ) {
                    String k = it.next();
                    if (k.equals("force")) continue;
                    int page = Integer.parseInt(k);
                    byte[] d = unhex(o.getString(k));
                    if (page < FIRST_PAGE || page > 39 || d.length != 4) throw new IllegalArgumentException("bad page " + k);
                    pages.put(page, d);
                }
                pending = new Pending(reqId, "write", pages, force);
            } catch (Exception e) {
                JSONObject out = new JSONObject();
                put(out, "reqId", reqId); put(out, "ok", false); put(out, "error", "Bad write request: " + e.getMessage());
                final String js = "window.SpoolTagNfc&&SpoolTagNfc._result(" + JSONObject.quote(out.toString()) + ")";
                runOnUiThread(() -> web.evaluateJavascript(js, null));
            }
        }

        @JavascriptInterface
        public void cancel() { pending = null; }

        @JavascriptInterface
        public void openSettings() { runOnUiThread(MainActivity.this::openSettings); }
    }
}
