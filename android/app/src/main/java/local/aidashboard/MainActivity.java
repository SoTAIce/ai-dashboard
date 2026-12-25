package local.aidashboard;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.os.BatteryManager;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import org.json.JSONObject;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

/**
 * AI 看板的安卓外壳：全屏横屏的 WebView，加载你自己服务器上的看板网页。
 * 第一次打开（或连不上时）显示内置的 setup.html 让你填服务器地址。
 * 网页通过 window.AidNative 调用原生能力：屏幕常亮、回到设置页。
 */
public class MainActivity extends Activity {
    private static final String PREFS = "aid";
    private static final String KEY_SERVER = "server";
    private static final String KEY_THEME = "theme";
    private static final String SETUP_URL = "file:///android_asset/setup.html";

    private WebView web;
    private SharedPreferences prefs;
    private final Handler main = new Handler(Looper.getMainLooper());
    /** 连续连不上服务器的次数，传给设置页决定多久后自动重试；成功打开看板后清零 */
    private int failures = 0;
    private ConnectivityManager.NetworkCallback netCallback;

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        prefs = getSharedPreferences(PREFS, MODE_PRIVATE);

        if (Build.VERSION.SDK_INT >= 28) {
            // 横屏时让网页铺满刘海那一侧，网页 CSS 已经用 safe-area 留了边距
            WindowManager.LayoutParams lp = getWindow().getAttributes();
            lp.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
            getWindow().setAttributes(lp);
        }

        createWebView();

        setKeepScreenOn(true);
        hideSystemUi();

        if (!handlePairing(getIntent())) {
            String server = prefs.getString(KEY_SERVER, null);
            if (server == null) showSetup(null);
            else web.loadUrl(server);
        }

        watchNetwork();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handlePairing(intent); // App 已经开着时扫码，也走配对流程
    }

    /**
     * 扫码配对：aidashboard://connect?server=…&token=…
     * 不直接保存，而是打开设置页预先填好，由你确认、测试通过后才保存。
     * 这样别的网页或应用即使发来这种链接，也没法悄悄把看板换成别的服务器。
     */
    private boolean handlePairing(Intent intent) {
        if (intent == null || !Intent.ACTION_VIEW.equals(intent.getAction())) return false;
        Uri u = intent.getData();
        if (u == null || !"aidashboard".equals(u.getScheme())) return false;
        if ("pair".equals(u.getHost())) return handleRemotePairing(u);
        if (!"connect".equals(u.getHost())) return false;
        String server = u.getQueryParameter("server");
        String token = u.getQueryParameter("token");
        web.loadUrl(SETUP_URL + "#pair=1&server=" + Uri.encode(server == null ? "" : server)
                + "&token=" + Uri.encode(token == null ? "" : token));
        return true;
    }

    /**
     * 扫了 Tengen 上的配对码：aidashboard://pair?…。交给内置页面去问你，这里只负责打开它。
     * 返回 false 时照常打开看板。
     */
    private boolean handleRemotePairing(Uri u) {
        if (prefs.getString(KEY_SERVER, null) == null) {
            showSetup("请先连接看板，再扫一次电脑上的配对码");
            return true;
        }
        openRemote(null, null, false, u.toString());
        return web.getUrl() != null; // App 是被扫码打开的，还要把看板也打开，回来时才有东西看
    }

    /** 打开内置页面。看板网页只能做到这一步：它拿不到配对密钥，也看不到里面的内容 */
    private void openRemote(String theme, String card, boolean talk, String link) {
        if (theme != null) prefs.edit().putString(KEY_THEME, theme).apply();
        startActivity(new Intent(this, RemoteActivity.class)
                .putExtra(RemoteActivity.SERVER, prefs.getString(KEY_SERVER, ""))
                .putExtra(RemoteActivity.TOKEN, viewToken())
                .putExtra(RemoteActivity.THEME, prefs.getString(KEY_THEME, "night"))
                .putExtra(RemoteActivity.CARD, card)
                .putExtra(RemoteActivity.TALK, talk)
                .putExtra(RemoteActivity.LINK, link));
    }

    /** 查看口令：内置页面取加密内容时要用。由系统密钥库加密保存，安卓 6 以下不存 */
    private SecureStore tokenStore() {
        return Build.VERSION.SDK_INT < 23 ? null : new SecureStore(new java.io.File(getFilesDir(), "view.bin"));
    }

    private String viewToken() {
        SecureStore s = tokenStore();
        String t = s == null ? null : s.load();
        return t == null ? "" : t;
    }

    private void rememberToken(String token) {
        SecureStore s = tokenStore();
        if (s == null || token == null || token.isEmpty() || token.length() > 500 || token.equals(viewToken())) return;
        try { s.save(token); } catch (java.io.IOException ignored) { }
    }

    /** 测试服务器：先看 api/health 是不是看板服务器，再用口令访问 api/state。在后台线程里跑，结果回调给设置页 */
    private JSONObject testServer(String server, String token) {
        JSONObject r = new JSONObject();
        try {
            String base = server.endsWith("/") ? server : server + "/";
            Object[] health = httpGet(base + "api/health");
            int code = (Integer) health[0];
            if (code != 200) return r.put("ok", false).put("kind", "http").put("code", code);
            if (!String.valueOf(health[1]).replace(" ", "").contains("\"ok\":true")) return r.put("ok", false).put("kind", "not_dashboard");
            if (token != null && !token.isEmpty()) {
                Object[] st = httpGet(base + "api/state?token=" + URLEncoder.encode(token, "UTF-8"));
                int c = (Integer) st[0];
                if (c == 401) return r.put("ok", false).put("kind", "token");
                if (c != 200) return r.put("ok", false).put("kind", "http").put("code", c);
            }
            return r.put("ok", true);
        } catch (javax.net.ssl.SSLException e) {
            return safePut(r, "tls", e);
        } catch (Exception e) {
            return safePut(r, "unreachable", e);
        }
    }

    private JSONObject safePut(JSONObject r, String kind, Exception e) {
        try {
            String msg = e.getMessage();
            r.put("ok", false).put("kind", kind).put("detail", msg != null ? msg : e.getClass().getSimpleName());
        } catch (Exception ignored) { }
        return r;
    }

    /** 返回 [状态码, 响应前 2KB 文本] */
    private Object[] httpGet(String url) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(8000);
        c.setReadTimeout(8000);
        c.setInstanceFollowRedirects(true);
        try {
            int code = c.getResponseCode();
            InputStream in = code >= 400 ? c.getErrorStream() : c.getInputStream();
            byte[] buf = new byte[2048];
            int n = 0;
            if (in != null) {
                int k;
                while (n < buf.length && (k = in.read(buf, n, buf.length - n)) > 0) n += k;
                in.close();
            }
            return new Object[]{code, new String(buf, 0, n, StandardCharsets.UTF_8)};
        } finally {
            c.disconnect();
        }
    }

    /** 创建 WebView。渲染进程崩溃后也用它重建 */
    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    private void createWebView() {
        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor("#0f1115"));
        setContentView(web);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setTextZoom(100); // 不跟随系统字体缩放，字号在看板设置里调
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setUserAgentString(s.getUserAgentString() + " AidApp/1");

        web.addJavascriptInterface(new Bridge(), "AidNative");
        web.setWebViewClient(new Client());
    }

    /**
     * 7×24 小时运行时，系统可能因为内存紧张杀掉网页的渲染进程。不处理的话整个 App 会被一起杀掉，
     * 副屏就黑了、要有人去重新打开。这里丢掉坏掉的 WebView，重建一个并重新打开看板。
     */
    private void recoverFromRendererCrash() {
        WebView dead = web;
        try { ((android.view.ViewGroup) dead.getParent()).removeView(dead); } catch (Exception ignored) { }
        try { dead.destroy(); } catch (Exception ignored) { }
        createWebView();
        String server = prefs.getString(KEY_SERVER, null);
        if (server == null) showSetup(null);
        else web.loadUrl(server);
    }

    /** 网络恢复时，如果正停在「连不上服务器」的设置页，自动重新打开看板 */
    private void watchNetwork() {
        if (Build.VERSION.SDK_INT < 24) return;
        ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
        if (cm == null) return;
        netCallback = new ConnectivityManager.NetworkCallback() {
            @Override
            public void onAvailable(Network network) {
                main.postDelayed(() -> {
                    String url = web.getUrl();
                    if (url != null && url.startsWith(SETUP_URL) && prefs.getString(KEY_SERVER, null) != null) {
                        web.loadUrl(prefs.getString(KEY_SERVER, null));
                    }
                }, 2000); // 等网络真正可用
            }
        };
        try { cm.registerDefaultNetworkCallback(netCallback); } catch (Exception ignored) { netCallback = null; }
    }

    // ---------- 页面切换 ----------

    private void showSetup(String error) {
        showSetup(error, false);
    }

    /** retry=true 表示网络或服务器出错，设置页会倒计时自动重试；地址填错等情况不自动重试 */
    private void showSetup(String error, boolean retry) {
        // 夜间调暗可能把背光调到了 2%，设置页没有代码负责恢复，先交还系统亮度，免得白天也看不清
        restoreBrightness();
        String url = SETUP_URL;
        if (error != null) {
            url += "#err=" + Uri.encode(error);
            if (retry) {
                failures++;
                // n 告诉设置页这是第几次失败，用来决定自动重试的等待时间
                url += "&n=" + failures;
            }
        }
        web.loadUrl(url);
    }

    private void restoreBrightness() {
        WindowManager.LayoutParams lp = getWindow().getAttributes();
        if (lp.screenBrightness == WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE) return;
        lp.screenBrightness = WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE;
        getWindow().setAttributes(lp);
    }

    private boolean isOurPage(Uri uri) {
        if (uri == null) return false;
        if ("file".equals(uri.getScheme())) return uri.toString().startsWith(SETUP_URL);
        String server = prefs.getString(KEY_SERVER, null);
        if (server == null) return false;
        Uri s = Uri.parse(server);
        return s.getHost() != null && s.getHost().equalsIgnoreCase(uri.getHost())
                && s.getPort() == uri.getPort() && s.getScheme() != null && s.getScheme().equals(uri.getScheme());
    }

    /** 只允许在 WebView 里打开看板服务器和设置页；其它链接交给系统浏览器。 */
    private boolean handleNavigation(Uri uri) {
        if (isOurPage(uri)) return false;
        if ("aidashboard".equals(uri.getScheme())) return true; // 配对只能由你扫码开始，网页不能代劳
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, uri));
        } catch (Exception ignored) {
            // 没有能打开它的应用就算了
        }
        return true;
    }

    private class Client extends WebViewClient {
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            return handleNavigation(request.getUrl());
        }

        @Override
        @SuppressWarnings("deprecation")
        public boolean shouldOverrideUrlLoading(WebView view, String url) {
            return handleNavigation(Uri.parse(url));
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            if (Build.VERSION.SDK_INT >= 23 && request.isForMainFrame() && !request.getUrl().toString().startsWith(SETUP_URL)) {
                showSetup("连不上服务器：" + error.getDescription(), true);
            }
        }

        @Override
        @SuppressWarnings("deprecation")
        public void onReceivedError(WebView view, int errorCode, String description, String failingUrl) {
            // 安卓 6 以下走这里（只会报主页面的错误）
            if (Build.VERSION.SDK_INT < 23 && failingUrl != null && !failingUrl.startsWith(SETUP_URL)) {
                showSetup("连不上服务器：" + description, true);
            }
        }

        @Override
        @android.annotation.TargetApi(26) // 安卓 8 起才有这个回调；更早的系统不会调用它
        public boolean onRenderProcessGone(WebView view, android.webkit.RenderProcessGoneDetail detail) {
            // 返回 true 表示我们自己处理，App 不会被杀；放到下一轮再重建，避免在回调里直接替换视图
            if (view == web) main.post(MainActivity.this::recoverFromRendererCrash);
            return true;
        }

        @Override
        public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
            int code = response.getStatusCode();
            if (request.isForMainFrame() && code >= 500) {
                showSetup("服务器返回 " + code + "，可能是服务没启动", true);
            }
        }
    }

    // ---------- 网页可调用的原生能力 ----------

    private class Bridge {
        /** 当前保存的服务器地址，没有时返回空字符串 */
        @JavascriptInterface
        public String getServer() {
            return prefs.getString(KEY_SERVER, "");
        }

        /** 保存服务器地址并打开；token 非空时带上 #token= 让网页记住查看口令 */
        @JavascriptInterface
        public void connect(final String server, final String token) {
            runOnUiThread(() -> {
                Uri u = Uri.parse(server);
                String scheme = u.getScheme();
                if (u.getHost() == null || !("https".equals(scheme) || "http".equals(scheme))) {
                    showSetup("地址格式不对：" + server);
                    return;
                }
                prefs.edit().putString(KEY_SERVER, server).apply();
                rememberToken(token);
                String url = server;
                if (token != null && !token.isEmpty()) url += "#token=" + Uri.encode(token);
                web.loadUrl(url);
            });
        }

        /** 看板网页登录后调用：内置页面也要用这个查看口令 */
        @JavascriptInterface
        public void rememberToken(final String token) {
            runOnUiThread(() -> MainActivity.this.rememberToken(token));
        }

        /** 和电脑上的 Tengen 配对过没有，决定显不显示「去处理」 */
        @JavascriptInterface
        public boolean isPaired() {
            return Build.VERSION.SDK_INT >= 23 && RemoteActivity.pairFile(MainActivity.this).exists();
        }

        /** 打开内置页面，看等你处理的事。card 是看板上那张卡片的编号 */
        @JavascriptInterface
        public void openRemote(final String theme, final String card) { open(theme, card, false); }

        /** 打开内置页面，看这张卡片的对话、和它说话 */
        @JavascriptInterface
        public void openTalk(final String theme, final String card) { open(theme, card, true); }

        private void open(String theme, String card, final boolean talk) {
            final String t = theme != null && theme.matches("\\w{1,20}") ? theme : "night", c = card != null && card.matches("[\\w-]{1,80}") ? card : "";
            runOnUiThread(() -> MainActivity.this.openRemote(t, c, talk && !c.isEmpty(), null));
        }

        /** 测试能不能连上服务器、口令对不对；结果通过 window.onTestResult(结果) 回调 */
        @JavascriptInterface
        public void test(final String server, final String token) {
            new Thread(() -> {
                final String json = testServer(server, token).toString();
                runOnUiThread(() -> web.evaluateJavascript("window.onTestResult && window.onTestResult(" + json + ")", null));
            }).start();
        }

        /** 重新打开已保存的服务器 */
        @JavascriptInterface
        public void reload() {
            runOnUiThread(() -> {
                String server = prefs.getString(KEY_SERVER, null);
                if (server == null) showSetup(null);
                else web.loadUrl(server);
            });
        }

        /** 回到填服务器地址的页面 */
        @JavascriptInterface
        public void openSetup() {
            runOnUiThread(() -> showSetup(null));
        }

        /** 由看板「保持屏幕常亮」开关控制 */
        @JavascriptInterface
        public void setKeepScreenOn(final boolean on) {
            runOnUiThread(() -> MainActivity.this.setKeepScreenOn(on));
        }

        /** 看板真正收到服务器数据后调用，重置失败计数。
         *  不能在 onPageFinished 里清零：加载失败时 WebView 也会对服务器地址回调它，退避就永远停在 10 秒。 */
        @JavascriptInterface
        public void markOnline() {
            runOnUiThread(() -> failures = 0);
        }

        /** 夜间调暗：0~1 之间是固定亮度，负数表示交还系统亮度 */
        @JavascriptInterface
        public void setBrightness(final float level) {
            runOnUiThread(() -> {
                WindowManager.LayoutParams lp = getWindow().getAttributes();
                lp.screenBrightness = level < 0
                        ? WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE
                        : Math.max(0.01f, Math.min(1f, level));
                getWindow().setAttributes(lp);
            });
        }

        /** 桌面模式：开启后可以在系统里把看板设为默认桌面，开机和按 Home 键都会直接打开它 */
        @JavascriptInterface
        public boolean isHomeModeEnabled() {
            return getPackageManager().getComponentEnabledSetting(homeAlias())
                    == PackageManager.COMPONENT_ENABLED_STATE_ENABLED;
        }

        @JavascriptInterface
        public void openHomeSettings() {
            runOnUiThread(() -> {
                // 先启用「可作为桌面」的入口（默认关闭，避免一装上就弹出选择桌面的对话框）
                getPackageManager().setComponentEnabledSetting(homeAlias(),
                        PackageManager.COMPONENT_ENABLED_STATE_ENABLED, PackageManager.DONT_KILL_APP);
                try {
                    startActivity(new Intent(Settings.ACTION_HOME_SETTINGS));
                } catch (Exception e) {
                    try { startActivity(new Intent(Settings.ACTION_SETTINGS)); } catch (Exception ignored) { }
                }
            });
        }

        /** 关闭桌面模式：去掉「可作为桌面」的入口，系统会回到原来的桌面 */
        @JavascriptInterface
        public void disableHomeMode() {
            runOnUiThread(() -> getPackageManager().setComponentEnabledSetting(homeAlias(),
                    PackageManager.COMPONENT_ENABLED_STATE_DISABLED, PackageManager.DONT_KILL_APP));
        }

        /**
         * 电量、充电状态、温度和电池健康，返回 JSON。网页本身读不到温度，所以由原生代码读系统的电池广播。
         * ACTION_BATTERY_CHANGED 是粘性广播，传 null 接收器就能直接拿到最近一次的状态，不需要权限。
         */
        @JavascriptInterface
        public String getBattery() {
            Intent b = registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
            if (b == null) return "{}";
            int level = b.getIntExtra(BatteryManager.EXTRA_LEVEL, -1);
            int scale = b.getIntExtra(BatteryManager.EXTRA_SCALE, 100);
            int status = b.getIntExtra(BatteryManager.EXTRA_STATUS, -1);
            int plugged = b.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0);
            int temp = b.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, Integer.MIN_VALUE); // 单位：0.1°C
            int health = b.getIntExtra(BatteryManager.EXTRA_HEALTH, BatteryManager.BATTERY_HEALTH_UNKNOWN);
            String pluggedName = plugged == BatteryManager.BATTERY_PLUGGED_AC ? "ac"
                    : plugged == BatteryManager.BATTERY_PLUGGED_USB ? "usb"
                    : plugged == BatteryManager.BATTERY_PLUGGED_WIRELESS ? "wireless"
                    : plugged != 0 ? "other" : "none";
            String healthName;
            switch (health) {
                case BatteryManager.BATTERY_HEALTH_GOOD: healthName = "good"; break;
                case BatteryManager.BATTERY_HEALTH_OVERHEAT: healthName = "overheat"; break;
                case BatteryManager.BATTERY_HEALTH_DEAD: healthName = "dead"; break;
                case BatteryManager.BATTERY_HEALTH_OVER_VOLTAGE: healthName = "over_voltage"; break;
                case BatteryManager.BATTERY_HEALTH_COLD: healthName = "cold"; break;
                case BatteryManager.BATTERY_HEALTH_UNSPECIFIED_FAILURE: healthName = "failure"; break;
                default: healthName = "unknown";
            }
            boolean charging = status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL;
            return "{\"level\":" + (level >= 0 && scale > 0 ? Math.round(level * 100f / scale) : -1)
                    + ",\"charging\":" + charging
                    + ",\"full\":" + (status == BatteryManager.BATTERY_STATUS_FULL)
                    + ",\"plugged\":\"" + pluggedName + "\""
                    + ",\"tempC\":" + (temp == Integer.MIN_VALUE ? "null" : String.valueOf(temp / 10f))
                    + ",\"health\":\"" + healthName + "\"}";
        }

        @JavascriptInterface
        public String version() {
            return BuildConfig.VERSION_NAME;
        }
    }

    private ComponentName homeAlias() {
        return new ComponentName(MainActivity.this, getPackageName() + ".HomeAlias");
    }

    // ---------- 全屏与常亮 ----------

    private void setKeepScreenOn(boolean on) {
        if (on) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
    }

    @SuppressWarnings("deprecation")
    private void hideSystemUi() {
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            WindowInsetsController c = getWindow().getInsetsController();
            if (c != null) {
                c.hide(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
                c.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            }
        } else {
            getWindow().getDecorView().setSystemUiVisibility(
                    View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                            | View.SYSTEM_UI_FLAG_FULLSCREEN
                            | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                            | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                            | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                            | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
        }
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) hideSystemUi(); // 下拉通知栏回来后重新隐藏
    }

    @Override
    protected void onResume() {
        super.onResume();
        web.onResume();
    }

    @Override
    protected void onPause() {
        web.onPause();
        super.onPause();
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    @Override
    protected void onDestroy() {
        if (netCallback != null && Build.VERSION.SDK_INT >= 24) {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            try { if (cm != null) cm.unregisterNetworkCallback(netCallback); } catch (Exception ignored) { }
        }
        main.removeCallbacksAndMessages(null);
        web.destroy();
        super.onDestroy();
    }
}
