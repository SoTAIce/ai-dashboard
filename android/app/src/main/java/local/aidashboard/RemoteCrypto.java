package local.aidashboard;

import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.security.AlgorithmParameters;
import java.security.GeneralSecurityException;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.MessageDigest;
import java.security.PrivateKey;
import java.security.PublicKey;
import java.security.SecureRandom;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECFieldFp;
import java.security.spec.ECGenParameterSpec;
import java.security.spec.ECParameterSpec;
import java.security.spec.ECPoint;
import java.security.spec.ECPrivateKeySpec;
import java.security.spec.ECPublicKeySpec;
import java.util.Arrays;

import javax.crypto.Cipher;
import javax.crypto.KeyAgreement;
import javax.crypto.Mac;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * 和电脑上的 Tengen 配对、加解密。只用系统自带的加密库，不依赖安卓的类，所以能在电脑上直接测试。
 * 另一半在 tengen 仓库的 internal/server/remotecrypt.go，两边必须算出一样的结果（见 test/remote-vectors.json）。
 *
 * 配对：电脑 offer（公钥）→ 手机 join（自己公钥和随机数的摘要）→ 电脑 nonce（随机数）→ 手机 reveal（公开刚才摘要的内容）。
 * 每一步都用二维码里的随机密钥签名。双方先承诺、后公开，所以就算二维码被人拍到，也没法凑出一样的 6 位数字。
 */
final class RemoteCrypto {
    static final String LABEL = "tengen-remote/1";
    static final String TO_PHONE = "pc>phone", TO_PC = "phone>pc";

    private static final SecureRandom RANDOM = new SecureRandom();
    private static final char[] B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".toCharArray();

    private RemoteCrypto() { }

    static byte[] random(int n) {
        byte[] b = new byte[n];
        RANDOM.nextBytes(b);
        return b;
    }

    // ---------- base64url，不带等号（java.util.Base64 要安卓 8 才有） ----------

    static String b64(byte[] in) {
        StringBuilder out = new StringBuilder((in.length * 4 + 2) / 3);
        for (int i = 0; i < in.length; i += 3) {
            int left = in.length - i;
            int v = (in[i] & 255) << 16 | (left > 1 ? (in[i + 1] & 255) << 8 : 0) | (left > 2 ? in[i + 2] & 255 : 0);
            out.append(B64[v >> 18]).append(B64[v >> 12 & 63]);
            if (left > 1) out.append(B64[v >> 6 & 63]);
            if (left > 2) out.append(B64[v & 63]);
        }
        return out.toString();
    }

    static byte[] unb64(String s) throws GeneralSecurityException {
        if (s == null || s.length() % 4 == 1) throw new GeneralSecurityException("bad base64");
        byte[] out = new byte[s.length() * 3 / 4];
        int v = 0, bits = 0, n = 0;
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            int d = c >= 'A' && c <= 'Z' ? c - 'A' : c >= 'a' && c <= 'z' ? c - 'a' + 26 : c >= '0' && c <= '9' ? c - '0' + 52 : c == '-' ? 62 : c == '_' ? 63 : -1;
            if (d < 0) throw new GeneralSecurityException("bad base64");
            v = v << 6 | d;
            bits += 6;
            if (bits >= 8) {
                bits -= 8;
                out[n++] = (byte) (v >> bits);
                v &= (1 << bits) - 1;
            }
        }
        return out;
    }

    // ---------- 摘要和签名 ----------

    /** 各部分用 | 连起来，它们自己都不含 |（最后一个可以有） */
    static byte[] joined(String... parts) {
        StringBuilder b = new StringBuilder(LABEL);
        for (String p : parts) b.append('|').append(p);
        return b.toString().getBytes(StandardCharsets.UTF_8);
    }

    static byte[] hash(String... parts) throws GeneralSecurityException {
        return MessageDigest.getInstance("SHA-256").digest(joined(parts));
    }

    private static byte[] hmac(byte[] key, byte[]... data) throws GeneralSecurityException {
        Mac m = Mac.getInstance("HmacSHA256");
        m.init(new SecretKeySpec(key, "HmacSHA256"));
        for (byte[] d : data) m.update(d);
        return m.doFinal();
    }

    static String mac(byte[] secret, String... parts) throws GeneralSecurityException {
        return b64(hmac(secret, joined(parts)));
    }

    static boolean signed(byte[] secret, String got, String... parts) throws GeneralSecurityException {
        return got != null && MessageDigest.isEqual(got.getBytes(StandardCharsets.UTF_8), mac(secret, parts).getBytes(StandardCharsets.UTF_8));
    }

    /** HKDF-SHA256，正好 32 字节 */
    static byte[] hkdf(byte[] from, byte[] salt, String info) throws GeneralSecurityException {
        return hmac(hmac(salt, from), info.getBytes(StandardCharsets.UTF_8), new byte[]{1});
    }

    // ---------- P-256 ----------

    static KeyPair newKey() throws GeneralSecurityException {
        KeyPairGenerator g = KeyPairGenerator.getInstance("EC");
        g.initialize(new ECGenParameterSpec("secp256r1"), RANDOM);
        return g.generateKeyPair();
    }

    private static byte[] fixed(BigInteger v) {
        byte[] raw = v.toByteArray(), out = new byte[32];
        int n = Math.min(raw.length, 32);
        System.arraycopy(raw, raw.length - n, out, 32 - n, n);
        return out;
    }

    /** 公钥：04 开头，后面是 X 和 Y，共 65 字节 */
    static byte[] encode(PublicKey key) {
        ECPoint w = ((ECPublicKey) key).getW();
        byte[] out = new byte[65];
        out[0] = 4;
        System.arraycopy(fixed(w.getAffineX()), 0, out, 1, 32);
        System.arraycopy(fixed(w.getAffineY()), 0, out, 33, 32);
        return out;
    }

    static PublicKey decode(byte[] raw, ECParameterSpec curve) throws GeneralSecurityException {
        if (raw.length != 65 || raw[0] != 4) throw new GeneralSecurityException("bad key");
        BigInteger x = new BigInteger(1, Arrays.copyOfRange(raw, 1, 33)), y = new BigInteger(1, Arrays.copyOfRange(raw, 33, 65));
        BigInteger p = ((ECFieldFp) curve.getCurve().getField()).getP();
        BigInteger right = x.multiply(x).add(curve.getCurve().getA()).multiply(x).add(curve.getCurve().getB()).mod(p);
        // 不在曲线上的点会泄露私钥
        if (x.compareTo(p) >= 0 || y.compareTo(p) >= 0 || !y.multiply(y).mod(p).equals(right)) throw new GeneralSecurityException("not on the curve");
        return KeyFactory.getInstance("EC").generatePublic(new ECPublicKeySpec(new ECPoint(x, y), curve));
    }

    /** 测试用：由固定的数字得到私钥 */
    static PrivateKey privateKey(byte[] d) throws GeneralSecurityException {
        AlgorithmParameters a = AlgorithmParameters.getInstance("EC");
        a.init(new ECGenParameterSpec("secp256r1"));
        return KeyFactory.getInstance("EC").generatePrivate(new ECPrivateKeySpec(new BigInteger(1, d), a.getParameterSpec(ECParameterSpec.class)));
    }

    // ---------- 配对，手机这一边 ----------

    static final class Handshake {
        final String pair;
        private final byte[] secret;
        private final PrivateKey key;
        final String pub, nonce, name, sign;
        private String pcPub, commit;
        /** 配对完成后才有 */
        String code;
        byte[] toPhone, toPc;

        /** sign：批准时签名用的公钥，在系统密钥库里、要验证指纹或锁屏密码才能用；没有锁屏时为空 */
        Handshake(String pair, byte[] secret, String phoneName, String sign) throws GeneralSecurityException {
            this(pair, secret, phoneName, newKey(), random(16), sign);
        }

        private Handshake(String pair, byte[] secret, String phoneName, KeyPair k, byte[] nonce, String sign) {
            this(pair, secret, phoneName, k.getPrivate(), encode(k.getPublic()), nonce, sign);
        }

        Handshake(String pair, byte[] secret, String phoneName, PrivateKey key, byte[] pub, byte[] nonce, String sign) {
            this.sign = sign;
            this.pair = pair;
            this.secret = secret.clone();
            this.key = key;
            this.pub = b64(pub);
            this.nonce = b64(nonce);
            this.name = b64(phoneName.getBytes(StandardCharsets.UTF_8));
        }

        /** 核对电脑的公钥，返回 [commit, mac] */
        String[] join(String pcPub, String mac) throws GeneralSecurityException {
            if (!signed(secret, mac, "offer", pair, pcPub)) throw new GeneralSecurityException("forged");
            this.pcPub = pcPub;
            commit = b64(hash("commit", pair, pub, nonce, sign));
            return new String[]{commit, mac(secret, "join", pair, pcPub, commit)};
        }

        /** 核对电脑的随机数，算出密钥和 6 位数字，返回 reveal 的签名 */
        String reveal(String pcNonce, String mac) throws GeneralSecurityException {
            if (commit == null || !signed(secret, mac, "nonce", pair, commit, pcNonce)) throw new GeneralSecurityException("forged");
            KeyAgreement a = KeyAgreement.getInstance("ECDH");
            a.init(key);
            a.doPhase(decode(unb64(pcPub), ((java.security.interfaces.ECKey) key).getParams()), true);
            byte[] shared = a.generateSecret(), from = Arrays.copyOf(shared, shared.length + secret.length);
            System.arraycopy(secret, 0, from, shared.length, secret.length);
            byte[] all = hash("all", pair, pcPub, pub, pcNonce, nonce, sign);
            toPhone = hkdf(from, all, LABEL + " " + TO_PHONE);
            toPc = hkdf(from, all, LABEL + " " + TO_PC);
            byte[] c = hash("code", b64(all));
            code = String.format(java.util.Locale.ROOT, "%06d", new BigInteger(1, Arrays.copyOf(c, 8)).mod(BigInteger.valueOf(1_000_000)).intValue());
            Arrays.fill(from, (byte) 0);
            return mac(secret, "reveal", pair, pub, nonce, name, sign);
        }

        void forget() { Arrays.fill(secret, (byte) 0); }
    }

    // ---------- 加解密 ----------

    /** AES-256-GCM。nonce 每次随机；配对编号、方向和序号绑进附加数据，改了就解不开 */
    private static byte[] gcm(int mode, byte[] key, byte[] nonce, byte[] data, String pair, String direction, long seq) throws GeneralSecurityException {
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(mode, new SecretKeySpec(key, "AES"), new GCMParameterSpec(128, nonce));
        c.updateAAD(joined(pair, direction, Long.toString(seq)));
        return c.doFinal(data);
    }

    /** 返回 [nonce, data] */
    static String[] seal(byte[] key, String pair, String direction, long seq, String text) throws GeneralSecurityException {
        return sealWith(key, random(12), pair, direction, seq, text);
    }

    static String[] sealWith(byte[] key, byte[] nonce, String pair, String direction, long seq, String text) throws GeneralSecurityException {
        return new String[]{b64(nonce), b64(gcm(Cipher.ENCRYPT_MODE, key, nonce, text.getBytes(StandardCharsets.UTF_8), pair, direction, seq))};
    }

    static String open(byte[] key, String pair, String direction, long seq, String nonce, String data) throws GeneralSecurityException {
        byte[] n = unb64(nonce);
        if (n.length != 12 || seq <= 0) throw new GeneralSecurityException("forged");
        return new String(gcm(Cipher.DECRYPT_MODE, key, n, unb64(data), pair, direction, seq), StandardCharsets.UTF_8);
    }
}
