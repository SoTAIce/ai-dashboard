package local.aidashboard;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.util.HashMap;
import java.util.Map;

/** 由 test/remote.test.mjs 编译运行：App 的加解密要和 Tengen 算出一样的结果。标准输入每行一个「名字=值」 */
public final class RemoteCheck {
    private static int done;

    private static void same(String what, String got, String want) {
        if (!want.equals(got)) throw new AssertionError(what + ": " + got + " != " + want);
        done++;
    }

    private interface Try { void run() throws GeneralSecurityException; }

    private static void refused(String what, Try t) {
        try { t.run(); } catch (GeneralSecurityException e) { done++; return; }
        throw new AssertionError("没有拒绝：" + what);
    }

    public static void main(String[] args) throws Exception {
        Map<String, String> v = new HashMap<>();
        BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        for (String l; (l = in.readLine()) != null; ) { int i = l.indexOf('='); v.put(l.substring(0, i), l.substring(i + 1)); }
        final String pair = v.get("pair");
        byte[] secret = RemoteCrypto.unb64(v.get("secret"));
        RemoteCrypto.Handshake h = new RemoteCrypto.Handshake(pair, secret, v.get("phoneName"), RemoteCrypto.privateKey(RemoteCrypto.unb64(v.get("phoneKey"))),
                RemoteCrypto.unb64(v.get("reveal.pub")), RemoteCrypto.unb64(v.get("phoneNonce")), v.get("reveal.sign"));
        refused("别人的公钥", () -> h.join(v.get("reveal.pub"), v.get("offer.mac")));
        refused("还没 join", () -> h.reveal(v.get("nonce.nonce"), v.get("nonce.mac")));
        String[] join = h.join(v.get("offer.pub"), v.get("offer.mac"));
        same("commit", join[0], v.get("join.commit"));
        same("join", join[1], v.get("join.mac"));
        refused("改过的随机数", () -> h.reveal(v.get("phoneNonce"), v.get("nonce.mac")));
        same("reveal", h.reveal(v.get("nonce.nonce"), v.get("nonce.mac")), v.get("reveal.mac"));
        same("item", RemoteCrypto.b64(RemoteCrypto.hash("item", v.get("item"))), v.get("itemHash"));
        same("act", RemoteCrypto.b64(java.security.MessageDigest.getInstance("SHA-256").digest(RemoteCrypto.joined("act", pair, v.get("act")))), v.get("actHash"));
        same("name", h.name, v.get("reveal.name"));
        same("code", h.code, v.get("code"));
        same("toPhone", RemoteCrypto.b64(h.toPhone), v.get("toPhoneKey"));
        same("toPc", RemoteCrypto.b64(h.toPc), v.get("toPcKey"));

        final long seq = Long.parseLong(v.get("down.seq"));
        final String nonce = v.get("down.nonce"), data = v.get("down.data");
        same("open", RemoteCrypto.open(h.toPhone, pair, RemoteCrypto.TO_PHONE, seq, nonce, data), v.get("text"));
        String[] up = RemoteCrypto.sealWith(h.toPc, RemoteCrypto.unb64(v.get("upNonce")), pair, RemoteCrypto.TO_PC, 1, v.get("text"));
        same("seal", up[1], v.get("up.data"));
        refused("换了序号", () -> RemoteCrypto.open(h.toPhone, pair, RemoteCrypto.TO_PHONE, seq + 1, nonce, data));
        refused("换了方向", () -> RemoteCrypto.open(h.toPhone, pair, RemoteCrypto.TO_PC, seq, nonce, data));
        refused("换了配对", () -> RemoteCrypto.open(h.toPhone, "other", RemoteCrypto.TO_PHONE, seq, nonce, data));
        refused("换了密钥", () -> RemoteCrypto.open(h.toPc, pair, RemoteCrypto.TO_PHONE, seq, nonce, data));
        refused("改了一个字", () -> RemoteCrypto.open(h.toPhone, pair, RemoteCrypto.TO_PHONE, seq, nonce, (data.charAt(0) == 'A' ? 'B' : 'A') + data.substring(1)));
        refused("短的 nonce", () -> RemoteCrypto.open(h.toPhone, pair, RemoteCrypto.TO_PHONE, seq, "AAAA", data));

        // 两台真的配一次，随机数每次不同
        java.util.Set<String> nonces = new java.util.HashSet<>();
        for (int i = 0; i < 500; i++) nonces.add(RemoteCrypto.seal(h.toPc, pair, RemoteCrypto.TO_PC, 1, "x")[0]);
        same("nonce 不重复", "" + nonces.size(), "500");
        for (int n = 0; n < 40; n++) { byte[] b = RemoteCrypto.random(n); same("b64", java.util.Arrays.toString(RemoteCrypto.unb64(RemoteCrypto.b64(b))), java.util.Arrays.toString(b)); }
        same("b64 和标准库一样", RemoteCrypto.b64(secret), java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(secret));
        for (String bad : new String[]{"A", "a+b=", "中文"}) refused("base64 " + bad, () -> RemoteCrypto.unb64(bad));
        final java.security.spec.ECParameterSpec curve = ((java.security.interfaces.ECKey) RemoteCrypto.newKey().getPublic()).getParams();
        for (int i = 0; i < 50; i++) { byte[] p = RemoteCrypto.encode(RemoteCrypto.newKey().getPublic()); same("公钥", RemoteCrypto.b64(RemoteCrypto.encode(RemoteCrypto.decode(p, curve))), RemoteCrypto.b64(p)); }
        final byte[] off = RemoteCrypto.unb64(v.get("offer.pub")); off[64] ^= 1;
        refused("不在曲线上", () -> RemoteCrypto.decode(off, curve));
        System.out.println("ok " + done);
    }
}
