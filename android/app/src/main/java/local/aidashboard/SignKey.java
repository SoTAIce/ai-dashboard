package local.aidashboard;

import android.annotation.TargetApi;
import android.app.KeyguardManager;
import android.content.Context;
import android.os.Build;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.security.keystore.UserNotAuthenticatedException;

import java.io.IOException;
import java.security.GeneralSecurityException;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.PrivateKey;
import java.security.Signature;
import java.security.spec.ECGenParameterSpec;
import java.util.Collections;

/**
 * 批准时签名用的密钥，存在安卓系统密钥库里，取不出来。
 * 系统只在你验证指纹或锁屏密码后的 10 分钟内让 App 用它（解锁手机也算一次验证），所以跳过页面上的提示也签不了名。
 * 没设锁屏的手机建不了这种密钥，只能看、拒绝和停止；取消锁屏后密钥会失效，要重新配对。
 */
@TargetApi(23)
final class SignKey implements RemoteSession.Signer {
    private static final String STORE = "AndroidKeyStore", NAME = "act-";
    private static final int VALID_S = 600;
    private final Context context;

    SignKey(Context c) { context = c.getApplicationContext(); }

    private static KeyStore store() throws GeneralSecurityException, IOException {
        KeyStore ks = KeyStore.getInstance(STORE);
        ks.load(null);
        return ks;
    }

    @Override
    @SuppressWarnings("deprecation")
    public String create(String pair) {
        KeyguardManager km = (KeyguardManager) context.getSystemService(Context.KEYGUARD_SERVICE);
        if (km == null || !km.isDeviceSecure()) return "";
        try {
            KeyGenParameterSpec.Builder b = new KeyGenParameterSpec.Builder(NAME + pair, KeyProperties.PURPOSE_SIGN)
                    .setAlgorithmParameterSpec(new ECGenParameterSpec("secp256r1")).setDigests(KeyProperties.DIGEST_SHA256).setUserAuthenticationRequired(true);
            if (Build.VERSION.SDK_INT >= 30) b.setUserAuthenticationParameters(VALID_S, KeyProperties.AUTH_BIOMETRIC_STRONG | KeyProperties.AUTH_DEVICE_CREDENTIAL);
            else b.setUserAuthenticationValidityDurationSeconds(VALID_S);
            KeyPairGenerator g = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, STORE);
            g.initialize(b.build());
            return RemoteCrypto.b64(RemoteCrypto.encode(g.generateKeyPair().getPublic()));
        } catch (GeneralSecurityException | RuntimeException e) { return ""; }
    }

    @Override
    public byte[] sign(String pair, byte[] data) throws RemoteSession.NeedsUser, GeneralSecurityException {
        try {
            PrivateKey k = (PrivateKey) store().getKey(NAME + pair, null);
            if (k == null) throw new GeneralSecurityException("no key");
            Signature s = Signature.getInstance("SHA256withECDSA");
            s.initSign(k);
            s.update(data);
            return s.sign();
        } catch (UserNotAuthenticatedException e) {
            throw new RemoteSession.NeedsUser();
        } catch (IOException | RuntimeException e) { throw new GeneralSecurityException(e); }
    }

    @Override
    public void keepOnly(String pair) {
        try {
            KeyStore ks = store();
            for (String a : Collections.list(ks.aliases())) if (a.startsWith(NAME) && !a.equals(NAME + pair)) ks.deleteEntry(a);
        } catch (GeneralSecurityException | IOException | RuntimeException ignored) { }
    }
}
