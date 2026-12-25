package local.aidashboard;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;

/**
 * 内置页面背后的逻辑：配对，以及从看板服务器取加密内容、解密后交给页面。不依赖安卓的类（org.json 除外）。
 * 页面打开时每 30 秒告诉电脑一次「我在看」，电脑收到才上传内容；页面关掉就停。
 * 解密后的内容只放内存。
 */
final class RemoteSession {
    /** 保存配对信息的地方，在 App 里由系统密钥库加密 */
    interface Store {
        String load();
        void save(String json) throws IOException;
        void clear();
    }

    interface Screen {
        void show(String json);
        /** 请用户验证指纹或锁屏密码，完成后调用 authed */
        void auth();
    }

    /** 批准时签名用的密钥，在 App 里由系统密钥库保管，验证一次管 10 分钟 */
    interface Signer {
        /** 为这次配对新建，返回公钥；手机没有锁屏时返回空 */
        String create(String pair);
        /** 用这次配对的密钥签名，返回 DER 格式 */
        byte[] sign(String pair, byte[] data) throws NeedsUser, GeneralSecurityException;
        /** 只留这次配对的，别的删掉 */
        void keepOnly(String pair);
    }

    /** 离上次验证超过 10 分钟，要再验证一次 */
    static final class NeedsUser extends Exception { }

    private static final int WAIT_S = 25, WATCH_MS = 30_000, PAIR_MS = 150_000, RESULT_MS = 45_000;
    private static final long SEQ_AHEAD = 1000;
    private static final int MOST = 400 * 1024;

    private final String server, token, phoneName;
    private final Store store;
    private final Screen screen;
    private final Signer signer;

    private JSONObject paired;                 // { pair, server, pc, out, in, seq, seen }
    private long seq, seqTop, seen;
    private String mark = "";
    private JSONArray items = new JSONArray();
    private final java.util.Map<String, String> raws = new java.util.HashMap<>(); // 每件事收到时的原文，回应时算摘要
    private boolean watched, online, acts, lock;
    private String talkCard = "", talkWho = "";  // 正在看哪个对话、里面的谁；空的就不要对话
    private JSONObject talk;
    private JSONObject act;                    // 正在做的事：{ id, do, item, card, options, text, state, ok, why, detail }
    private String problem = "";
    private volatile int run;                  // 变了，之前的线程就停
    private volatile HttpURLConnection waiting;
    private JSONObject offer;                  // 扫到、还没确认的配对

    RemoteSession(String server, String token, String phoneName, Store store, Signer signer, Screen screen) {
        this.server = trim(server);
        this.token = token == null ? "" : token;
        this.phoneName = phoneName;
        this.store = store;
        this.screen = screen;
        this.signer = signer;
        try {
            String raw = store.load();
            if (raw != null) {
                JSONObject p = new JSONObject(raw);
                if (p.getString("server").equals(this.server)) {
                    paired = p;
                    seq = seqTop = p.getLong("seq");
                    seen = p.getLong("seen");
                }
            }
        } catch (JSONException e) { paired = null; }
    }

    private static String trim(String s) {
        s = s == null ? "" : s.trim();
        int cut = s.indexOf('#');
        if (cut >= 0) s = s.substring(0, cut);
        while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
        return s;
    }

    /** 协议、主机和端口都一样才算同一个看板 */
    static boolean sameServer(String a, String b) {
        try {
            URI x = new URI(trim(a)), y = new URI(trim(b));
            return x.getHost() != null && x.getScheme().equalsIgnoreCase(y.getScheme()) && x.getHost().equalsIgnoreCase(y.getHost())
                    && port(x) == port(y) && String.valueOf(x.getPath()).equals(String.valueOf(y.getPath()));
        } catch (Exception e) { return false; }
    }

    private static int port(URI u) { return u.getPort() > 0 ? u.getPort() : "https".equalsIgnoreCase(u.getScheme()) ? 443 : 80; }

    // ---------- 页面 ----------

    synchronized void start() {
        final int mine = ++run;
        if (offer != null) { ask(); return; } // 配对时切走过，从头问
        if (paired == null) { say("none", ""); return; }
        online = false;
        problem = "";
        showList();
        new Thread(() -> listen(mine), "remote-listen").start();
        new Thread(() -> watch(mine), "remote-watch").start();
    }

    synchronized void stop() {
        run++;
        items = new JSONArray();
        raws.clear();
        talk = null;
        act = null;
        watched = false;
        mark = "";
        if (paired != null) keep();
        HttpURLConnection c = waiting;
        if (c != null) new Thread(c::disconnect).start(); // 安卓不许在界面线程上碰网络
        notifyAll();
    }

    private void say(String view, String why) { say(view, why, null); }

    private void say(String view, String why, JSONObject more) {
        try {
            JSONObject o = more == null ? new JSONObject() : more;
            screen.show(o.put("view", view).put("why", why).put("plain", isPlain()).toString());
        } catch (JSONException ignored) { }
    }

    /** 没有加密的地址：口令会明文经过网络，内容仍是加密的 */
    private boolean isPlain() {
        try {
            URI u = new URI(server);
            String h = String.valueOf(u.getHost());
            return "http".equalsIgnoreCase(u.getScheme()) && !h.equals("localhost") && !h.startsWith("127.");
        } catch (Exception e) { return false; }
    }

    private synchronized void showList() {
        if (paired == null) return;
        try {
            say("list", problem, new JSONObject().put("pc", paired.optString("pc")).put("online", online).put("watched", watched).put("items", items).put("acts", acts).put("lock", lock).put("act", act).put("talk", talk));
        } catch (JSONException ignored) { }
    }

    // ---------- 配对 ----------

    /** 扫码得到的链接：aidashboard://pair?server=…&pair=…&key=…&name=…。先问用户，点了「配对」才开始 */
    synchronized void scanned(String link) {
        run++;
        try {
            URI u = new URI(link);
            if (!"aidashboard".equals(u.getScheme()) || !"pair".equals(u.getHost())) throw new IOException();
            JSONObject q = new JSONObject();
            for (String part : u.getRawQuery().split("&")) {
                int i = part.indexOf('=');
                if (i > 0) q.put(part.substring(0, i), URLDecoder.decode(part.substring(i + 1), "UTF-8"));
            }
            if (!q.getString("pair").matches("[\\w-]{16,40}") || RemoteCrypto.unb64(q.getString("key")).length != 32) throw new IOException();
            if (!sameServer(q.getString("server"), server)) { offer = null; say("pair", "other-server", new JSONObject().put("server", trim(q.getString("server")))); return; }
            offer = q;
            String name = q.optString("name", "").replaceAll("\\s+", " ").trim();
            q.put("name", name.substring(0, Math.min(60, name.length())));
            ask();
        } catch (Exception e) {
            offer = null;
            say("pair", "bad-code");
        }
    }

    private void ask() {
        try { say("pair", "", new JSONObject().put("step", "ask").put("pc", offer.optString("name")).put("again", paired != null)); } catch (JSONException ignored) { }
    }

    synchronized void pair() {
        if (offer == null) return;
        final JSONObject q = offer;
        final int mine = ++run;
        say("pair", "", copy("step", "working"));
        new Thread(() -> {
            String why = "";
            try { why = shake(mine, q); } catch (GeneralSecurityException e) { why = "forged"; } catch (JSONException e) { why = "bad-code"; }
            synchronized (RemoteSession.this) {
                if (run != mine) return;
                offer = null;
                if (why.isEmpty()) start();
                else say("pair", why);
            }
        }, "remote-pair").start();
    }

    synchronized void cancelPair() {
        offer = null;
        start();
    }

    private static JSONObject copy(String k, Object v) {
        try { return new JSONObject().put(k, v); } catch (JSONException e) { return new JSONObject(); }
    }

    /** 返回失败的原因，成功时为空 */
    private String shake(int mine, JSONObject q) throws GeneralSecurityException, JSONException {
        String id = q.getString("pair");
        RemoteCrypto.Handshake h = new RemoteCrypto.Handshake(id, RemoteCrypto.unb64(q.getString("key")), phoneName, signer.create(id));
        long end = System.currentTimeMillis() + PAIR_MS, after = 0;
        int step = 0;
        try {
            while (run == mine && System.currentTimeMillis() < end) {
                Answer a = call("GET", id, "&wait=10&after=" + after, null, true);
                if (run != mine) return "";
                if (!a.why.isEmpty()) {
                    if (a.why.equals("away")) { if (step == 0) return "expired"; pause(mine, 1000); continue; }
                    if (a.why.equals("unreachable") && step > 0) { pause(mine, 1500); continue; }
                    return a.why;
                }
                after = a.body.optLong("id", after);
                JSONObject m = a.body.optJSONObject("msg");
                if (m == null) continue;
                String k = m.optString("k");
                if (step == 0 && k.equals("offer")) {
                    String[] j = h.join(m.optString("pub"), m.optString("mac"));
                    String why = send(id, new JSONObject().put("k", "join").put("commit", j[0]).put("mac", j[1]));
                    if (!why.isEmpty()) return why;
                    step = 1;
                } else if (step == 1 && k.equals("nonce")) {
                    String mac = h.reveal(m.optString("nonce"), m.optString("mac"));
                    String why = send(id, new JSONObject().put("k", "reveal").put("pub", h.pub).put("nonce", h.nonce).put("name", h.name).put("sign", h.sign).put("mac", mac));
                    if (!why.isEmpty()) return why;
                    step = 2;
                    synchronized (this) { if (run == mine) say("pair", "", copy("step", "compare").put("code", h.code).put("nolock", h.sign.isEmpty())); }
                } else if (step == 2 && k.equals("sealed")) {
                    // 能解开，说明电脑上点了「确认」。到这时才保存，之前的配对也到这时才换掉
                    RemoteCrypto.open(h.toPhone, id, RemoteCrypto.TO_PHONE, m.optLong("seq"), m.optString("nonce"), m.optString("data"));
                    synchronized (this) {
                        if (run != mine) return "";
                        paired = new JSONObject().put("pair", id).put("server", server).put("pc", q.optString("name")).put("out", RemoteCrypto.b64(h.toPc)).put("in", RemoteCrypto.b64(h.toPhone)).put("seq", 1).put("seen", 0);
                        seq = seqTop = 1;
                        seen = 0;
                        try { store.save(paired.toString()); } catch (IOException e) { paired = null; return "store"; }
                        signer.keepOnly(id);
                    }
                    return "";
                }
            }
            return run == mine ? "expired" : "";
        } finally { h.forget(); }
    }

    // ---------- 收和发 ----------

    private void listen(int mine) {
        long after = 0;
        int failed = 0;
        while (run == mine) {
            String id = pairId();
            if (id == null) return;
            long begun = System.currentTimeMillis();
            Answer a = call("GET", id, "&wait=" + (after == 0 ? 0 : WAIT_S) + "&after=" + after, null, true);
            if (run != mine) return;
            if (!a.why.isEmpty()) {
                synchronized (this) {
                    if (run != mine) return;
                    online = false;
                    problem = a.why.equals("away") ? "" : a.why;
                    if (a.why.equals("away")) { items = new JSONArray(); talk = null; watched = false; }
                    showList();
                }
                if (a.why.equals("away")) after = 0;
                pause(mine, a.why.equals("away") ? 3000 : Math.min(30_000, 2000L << Math.min(failed++, 4)));
                continue;
            }
            failed = 0;
            JSONObject m = a.body.optJSONObject("msg");
            boolean first;
            synchronized (this) { first = !online || !problem.isEmpty(); online = true; problem = ""; }
            if (m != null) take(mine, m); else if (first) showList();
            long was = after;
            after = Math.max(1, a.body.optLong("id", after));
            if (was > 0 && System.currentTimeMillis() - begun < 300) pause(mine, m == null ? 1000 : 300); // 服务器没有真的等，别不停地问
        }
    }

    private synchronized String pairId() { return paired == null ? null : paired.optString("pair"); }

    private void take(int mine, JSONObject m) {
        synchronized (this) {
            if (run != mine || paired == null) return;
            long n = m.optLong("seq");
            if (!m.optString("k").equals("sealed") || n < seen) return; // 比见过的还旧：有人重放
            JSONObject s;
            try {
                s = new JSONObject(RemoteCrypto.open(RemoteCrypto.unb64(paired.getString("in")), paired.getString("pair"), RemoteCrypto.TO_PHONE, n, m.optString("nonce"), m.optString("data")));
            } catch (GeneralSecurityException | JSONException e) { return; }
            seen = n;
            if (s.optString("t").equals("removed")) {
                paired = null;
                items = new JSONArray();
                store.clear();
                signer.keepOnly("");
                run++;
                notifyAll();
                say("none", "removed");
                return;
            }
            boolean fresh = !s.optString("mark").equals(mark);
            mark = s.optString("mark");
            watched = s.optBoolean("watched");
            acts = s.optBoolean("acts");
            lock = s.optBoolean("lock");
            talk = talkCard.isEmpty() ? null : s.optJSONObject("talk");
            items = new JSONArray();
            raws.clear();
            JSONArray list = s.optJSONArray("items");
            for (int i = 0; list != null && i < list.length(); i++) {
                try {
                    JSONObject x = new JSONObject(list.getString(i));
                    raws.put(x.getString("id"), list.getString(i));
                    items.put(x);
                } catch (JSONException ignored) { }
            }
            JSONArray did = s.optJSONArray("did");
            for (int i = 0; did != null && act != null && i < did.length(); i++) {
                JSONObject d = did.optJSONObject(i);
                if (d != null && d.optString("id").equals(act.optString("id"))) finish(d.optBoolean("ok"), d.optString("why"), d.optString("detail"));
            }
            if (!watched && fresh) notifyAll(); // 电脑刚启动，还不知道我在看
            showList();
        }
    }

    /** 页面打开了一个对话，或换了看谁；card 为空就是不看了。电脑只传正在看的这一个 */
    synchronized void talk(String card, String who) {
        if (card.equals(talkCard) && who.equals(talkWho)) return;
        if (!card.equals(talkCard)) talk = null;
        talkCard = card;
        talkWho = who;
        notifyAll();
        showList();
    }

    private void watch(int mine) {
        String told = null, card = "", who = "";
        while (run == mine) {
            String now;
            synchronized (this) { now = mark; card = talkCard; who = talkWho; }
            if (!now.isEmpty()) {
                String why = "other";
                try { why = tell(new JSONObject().put("t", "watch").put("mark", now).put("card", card).put("who", who)); } catch (JSONException ignored) { }
                if (!why.isEmpty()) { pause(mine, 3000); continue; }
                told = now;
            }
            long end = System.currentTimeMillis() + (told == null ? 1000 : WATCH_MS);
            synchronized (this) {
                while (run == mine && System.currentTimeMillis() < end) {
                    if (!mark.isEmpty() && !mark.equals(told) && (told == null || !watched)) break;
                    if (!mark.isEmpty() && (!card.equals(talkCard) || !who.equals(talkWho))) break;
                    try { wait(Math.max(1, end - System.currentTimeMillis())); } catch (InterruptedException e) { return; }
                }
            }
        }
    }

    // ---------- 回应 ----------

    /** 拒绝和停止随时都能点，别的都要先验证：它们会让 AI 动起来 */
    private static boolean needsLock(String what) { return !what.equals("deny") && !what.equals("stop"); }

    /** 页面上点了什么：{ do, item, card, who, options, text }。同一时间只做一件 */
    synchronized void act(JSONObject ask) {
        if (paired == null || act != null && !act.optString("state").equals("done")) return;
        try {
            act = new JSONObject().put("id", RemoteCrypto.b64(RemoteCrypto.random(12))).put("do", ask.getString("do")).put("item", ask.optString("item")).put("card", ask.optString("card")).put("who", ask.optString("who"))
                    .put("options", ask.optJSONArray("options") == null ? new JSONArray() : ask.optJSONArray("options")).put("text", ask.optString("text"));
        } catch (JSONException e) { act = null; return; }
        go();
    }

    /** 没等到结果时再发一次。编号不变，电脑已经做过的话不会再做，只会再说一遍结果 */
    synchronized void again() { if (act != null && act.optString("state").equals("done")) go(); }

    /** 看过结果了 */
    synchronized void seen() { if (act != null && act.optString("state").equals("done")) { act = null; showList(); } }

    synchronized void authed(boolean ok) {
        if (act == null || !act.optString("state").equals("auth")) return;
        if (ok) go(); else finish(false, "cancelled", "");
    }

    private synchronized void go() {
        state("sent");
        final JSONObject a = act;
        final int mine = run;
        new Thread(() -> {
            String why = attempt(a);
            synchronized (RemoteSession.this) {
                if (act != a || run != mine) return;
                if (why == null) { state("auth"); screen.auth(); return; }
                if (!why.isEmpty()) { finish(false, why, ""); return; }
            }
            pause(mine, RESULT_MS);
            synchronized (RemoteSession.this) { if (act == a && run == mine && a.optString("state").equals("sent")) finish(false, "timeout", ""); }
        }, "remote-act").start();
    }

    private void state(String s) {
        try { act.put("state", s); } catch (JSONException ignored) { }
        showList();
    }

    private void finish(boolean ok, String why, String detail) {
        try { act.put("ok", ok).put("why", why).put("detail", detail); } catch (JSONException ignored) { }
        state("done");
    }

    /** 签名、加密、发出。返回失败的原因，成功时为空；要先验证时为 null */
    private String attempt(JSONObject a) {
        String id, body;
        boolean guarded = needsLock(a.optString("do"));
        synchronized (this) {
            if (paired == null) return "none";
            id = paired.optString("pair");
            String raw = raws.get(a.optString("item"));
            boolean loose = a.optString("do").matches("stop|say|go"); // 说的不是清单里的某件事
            if (raw == null && !loose) return "answered"; // 等验证的时候，已经在别处处理了
            if (guarded && !lock) return "nolock";
            try {
                body = new JSONObject().put("id", a.getString("id")).put("mark", mark).put("do", a.getString("do")).put("item", a.getString("item")).put("card", a.getString("card")).put("who", a.getString("who"))
                        .put("hash", raw == null ? "" : RemoteCrypto.b64(RemoteCrypto.hash("item", raw))).put("options", a.getJSONArray("options")).put("text", a.getString("text")).toString();
            } catch (JSONException | GeneralSecurityException e) { return "store"; }
        }
        try {
            JSONObject says = new JSONObject().put("t", "act").put("body", body);
            if (guarded) says.put("sig", RemoteCrypto.b64(signer.sign(id, RemoteCrypto.joined("act", id, body))));
            return tell(says);
        } catch (NeedsUser e) {
            return null;
        } catch (GeneralSecurityException e) {
            return "lock-gone";
        } catch (JSONException e) { return "store"; }
    }

    /** 加密后发给电脑，返回失败的原因 */
    private String tell(JSONObject what) {
        String id;
        JSONObject n;
        synchronized (this) {
            if (paired == null) return "none";
            id = paired.optString("pair");
            if (seq >= seqTop) { // 先占一段序号再用：App 被杀掉后也不会重复
                long was = seqTop;
                seqTop = seq + SEQ_AHEAD;
                if (!keep()) { seqTop = was; return "store"; }
            }
            long mine = seq++;
            try {
                String[] s = RemoteCrypto.seal(RemoteCrypto.unb64(paired.getString("out")), id, RemoteCrypto.TO_PC, mine, what.toString());
                n = new JSONObject().put("k", "sealed").put("seq", mine).put("nonce", s[0]).put("data", s[1]);
            } catch (GeneralSecurityException | JSONException e) { return "store"; }
        }
        return send(id, n);
    }

    private synchronized boolean keep() {
        try {
            store.save(paired.put("seq", seqTop).put("seen", seen).toString());
            return true;
        } catch (IOException | JSONException e) { return false; }
    }

    private void pause(int mine, long ms) {
        long end = System.currentTimeMillis() + ms;
        synchronized (this) {
            while (run == mine && System.currentTimeMillis() < end) {
                try { wait(Math.max(1, end - System.currentTimeMillis())); } catch (InterruptedException e) { return; }
            }
        }
    }

    // ---------- 网络 ----------

    private static final class Answer {
        final String why;
        final JSONObject body;
        Answer(String why, JSONObject body) { this.why = why; this.body = body; }
    }

    private String send(String pair, JSONObject msg) {
        try { return call("POST", pair, "", new JSONObject().put("msg", msg).toString(), false).why; } catch (JSONException e) { return "other"; }
    }

    /** http:// 和 https:// 都可以，不跟随跳转；口令只放请求头 */
    private Answer call(String method, String pair, String more, String body, boolean waits) {
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(server + "/api/relay/phone?pair=" + pair + more).openConnection();
            if (waits) waiting = c;
            c.setRequestMethod(method);
            c.setConnectTimeout(8000);
            c.setReadTimeout((WAIT_S + 10) * 1000);
            c.setInstanceFollowRedirects(false);
            c.setUseCaches(false);
            c.setRequestProperty("Authorization", "Bearer " + token);
            if (body != null) {
                c.setDoOutput(true);
                c.setRequestProperty("Content-Type", "application/json");
                byte[] raw = body.getBytes(StandardCharsets.UTF_8);
                c.setFixedLengthStreamingMode(raw.length);
                try (OutputStream out = c.getOutputStream()) { out.write(raw); }
            }
            int code = c.getResponseCode();
            String text = read(code >= 400 ? c.getErrorStream() : c.getInputStream());
            if (code == 200) {
                JSONObject o = new JSONObject(text);
                return o.optBoolean("ok") ? new Answer("", o) : new Answer("other", null);
            }
            if (code == 404) return new Answer(text.contains("unknown pair") ? "away" : "old", null);
            return new Answer(code == 401 || code == 403 ? "token" : code / 100 == 3 ? "redirect" : "other", null);
        } catch (JSONException e) {
            return new Answer("old", null); // 有回应，但不是看板的
        } catch (javax.net.ssl.SSLException e) {
            return new Answer("tls", null);
        } catch (IOException | RuntimeException e) {
            return new Answer("unreachable", null);
        } finally {
            if (waits) waiting = null;
            if (c != null && !method.equals("GET")) c.disconnect();
        }
    }

    private static String read(InputStream in) throws IOException {
        if (in == null) return "";
        try (InputStream i = in) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] b = new byte[8192];
            for (int n; (n = i.read(b)) > 0; ) {
                out.write(b, 0, n);
                if (out.size() > MOST) throw new IOException("too large");
            }
            return new String(out.toByteArray(), StandardCharsets.UTF_8);
        }
    }
}
