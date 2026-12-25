package local.aidashboard;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;

/**
 * 看等你处理的事。页面装在 App 里（assets/remote.html），不从看板服务器下载；运行在单独的进程里，和看板网页分开。
 * 这个页面不能上网、不能打开别的网址，看板网页也碰不到它。联网和解密在 RemoteSession。
 * 只能由本 App 打开（exported=false）：看板网页请 MainActivity 打开，或者扫配对二维码。
 */
public class RemoteActivity extends Activity {
    static final String SERVER = "server", TOKEN = "token", THEME = "theme", CARD = "card", TALK = "talk", LINK = "link";
    private static final String PAGE = "file:///android_asset/remote.html";

    /** 有没有配对过。只看文件在不在，两个进程都能用 */
    static File pairFile(android.content.Context c) { return new File(c.getFilesDir(), "remote.bin"); }

    private final Handler main = new Handler(Looper.getMainLooper());
    private WebView web;
    private RemoteSession session;
    private boolean ready, shown;
    /** 正在系统的验证界面上：我们被盖住了，但不算离开 */
    private boolean asking;
    private static final int ASK = 1, ASK_MS = 60_000;
    private String link;

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        if (Build.VERSION.SDK_INT >= 28) {
            try { WebView.setDataDirectorySuffix("remote"); } catch (IllegalStateException ignored) { } // 每个进程只能设一次，设过了就好
            WindowManager.LayoutParams lp = getWindow().getAttributes();
            lp.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
            getWindow().setAttributes(lp);
        }
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor("#0f1115"));
        setContentView(web);
        makeRoomForKeyboard();
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setTextZoom(100);
        s.setBlockNetworkLoads(true);
        s.setAllowContentAccess(false);
        s.setAllowFileAccessFromFileURLs(false);
        s.setAllowUniversalAccessFromFileURLs(false);
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) { return true; }

            @Override
            @SuppressWarnings("deprecation")
            public boolean shouldOverrideUrlLoading(WebView v, String url) { return true; }

            @Override
            @android.annotation.TargetApi(26)
            public boolean onRenderProcessGone(WebView v, android.webkit.RenderProcessGoneDetail d) {
                finish(); // 回看板，下次重新打开
                return true;
            }
        });
        web.addJavascriptInterface(new Bridge(), "AidRemote");
        open(getIntent());
        web.loadUrl(PAGE);
        hideSystemUi();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        main.removeCallbacks(gaveUp);
        asking = false;
        if (session != null) session.stop();
        open(intent);
        begin();
    }

    private void open(Intent i) {
        link = i.getStringExtra(LINK);
        session = Build.VERSION.SDK_INT < 23 ? null : new RemoteSession(i.getStringExtra(SERVER), i.getStringExtra(TOKEN), Build.MODEL, new SecureStore(pairFile(this)), new SignKey(this), new RemoteSession.Screen() {
            @Override public void show(String json) { RemoteActivity.this.show(json); }
            @Override public void auth() { main.post(RemoteActivity.this::askUser); }
        });
    }

    /** 全屏时系统不会为键盘让出位置，输入框会被盖住：自己把页面缩到键盘上方 */
    private void makeRoomForKeyboard() {
        final android.graphics.Rect seen = new android.graphics.Rect();
        web.getViewTreeObserver().addOnGlobalLayoutListener(() -> {
            View all = getWindow().getDecorView();
            all.getWindowVisibleDisplayFrame(seen);
            int[] at = new int[2];
            web.getLocationOnScreen(at);
            boolean open = all.getHeight() - seen.bottom > all.getHeight() / 5;
            int height = open ? Math.max(1, seen.bottom - at[1]) : android.view.ViewGroup.LayoutParams.MATCH_PARENT;
            android.view.ViewGroup.LayoutParams p = web.getLayoutParams();
            if (p.height != height) { p.height = height; web.setLayoutParams(p); }
        });
    }

    /** 页面准备好、而且正在前台时才开始 */
    private void begin() {
        if (!ready || !shown) return;
        JSONObject o = new JSONObject();
        try { o.put("theme", getIntent().getStringExtra(THEME)).put("card", getIntent().getStringExtra(CARD)).put("talk", getIntent().getBooleanExtra(TALK, false)); } catch (JSONException ignored) { }
        web.evaluateJavascript("onOpen(" + js(o.toString()) + ")", null);
        if (session == null) { show("{\"view\":\"none\",\"why\":\"old-android\"}"); return; }
        if (link != null) {
            String l = link;
            link = null;
            session.scanned(l);
        } else session.start();
    }

    /** 请系统验证指纹或锁屏密码。通过后，签名密钥 10 分钟内可用 */
    @SuppressWarnings("deprecation")
    private void askUser() {
        android.app.KeyguardManager km = (android.app.KeyguardManager) getSystemService(KEYGUARD_SERVICE);
        Intent i = km == null ? null : km.createConfirmDeviceCredentialIntent("确认是你", "验证后 10 分钟内可以批准、回答和确认分工");
        if (i == null || !shown) { if (session != null) session.authed(false); return; }
        asking = true;
        main.postDelayed(gaveUp, ASK_MS);
        try { startActivityForResult(i, ASK); } catch (RuntimeException e) { answered(false); asking = false; }
    }

    /** 验证界面放着不管：当作离开了，不再接收内容 */
    private final Runnable gaveUp = () -> { if (asking && !shown) { asking = false; if (session != null) session.stop(); } };

    private void answered(boolean ok) {
        main.removeCallbacks(gaveUp);
        if (asking) session.authed(ok); // 不在等了的话，会话已经停了
    }

    @Override
    protected void onActivityResult(int code, int result, Intent data) {
        super.onActivityResult(code, result, data);
        if (code == ASK) answered(result == RESULT_OK);
    }

    private void show(String json) {
        main.post(() -> { if (!isFinishing()) web.evaluateJavascript("onRemote(" + js(json) + ")", null); });
    }

    /** JSON 可以直接当 JavaScript 用，除了这两个换行符 */
    private static String js(String json) { return json.replace("\u2028", "\\u2028").replace("\u2029", "\\u2029"); }

    @Override
    protected void onResume() {
        super.onResume();
        shown = true;
        hideSystemUi();
        if (asking) { asking = false; return; } // 验证完回来，会话一直在
        begin();
    }

    @Override
    protected void onPause() {
        shown = false;
        if (session != null && !asking) session.stop(); // 不在看了，电脑就不再上传
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        main.removeCallbacksAndMessages(null);
        if (session != null) session.stop();
        web.destroy();
        super.onDestroy();
    }

    @Override
    public void onWindowFocusChanged(boolean has) {
        super.onWindowFocusChanged(has);
        if (has) hideSystemUi();
    }

    @SuppressWarnings("deprecation")
    private void hideSystemUi() {
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController c = getWindow().getInsetsController();
            if (c != null) {
                c.hide(WindowInsets.Type.systemBars());
                c.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            }
        } else {
            getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY | View.SYSTEM_UI_FLAG_FULLSCREEN | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                    | View.SYSTEM_UI_FLAG_LAYOUT_STABLE | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
        }
    }

    private final class Bridge {
        @JavascriptInterface
        public void call(String json) {
            main.post(() -> {
                String t;
                JSONObject o;
                try { o = new JSONObject(json); t = o.optString("t"); } catch (JSONException e) { return; }
                switch (t) {
                    case "ready": ready = true; begin(); break;
                    case "pair": if (session != null) session.pair(); break;
                    case "cancel": if (session != null) session.cancelPair(); finish(); break;
                    case "talk": if (session != null) session.talk(o.optString("card"), o.optString("who")); break;
                    case "act": if (session != null) session.act(o); break;
                    case "again": if (session != null) session.again(); break;
                    case "seen": if (session != null) session.seen(); break;
                    case "close": finish(); break;
                    default:
                }
            });
        }
    }
}
