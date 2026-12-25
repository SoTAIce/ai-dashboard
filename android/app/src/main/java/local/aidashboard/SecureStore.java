package local.aidashboard;

import android.annotation.TargetApi;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.util.Arrays;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * 把一小段文字加密存成文件。密钥在安卓系统密钥库里，取不出来，只能请系统用它加解密；需要安卓 6 以上。
 * 解不开（系统密钥库被清空、文件坏了）就当作没有。
 */
@TargetApi(23)
final class SecureStore implements RemoteSession.Store {
    private static final String ALIAS = "aid-store", STORE = "AndroidKeyStore";
    private final File file;

    SecureStore(File file) { this.file = file; }

    private static SecretKey key() throws GeneralSecurityException, IOException {
        KeyStore ks = KeyStore.getInstance(STORE);
        ks.load(null);
        SecretKey k = (SecretKey) ks.getKey(ALIAS, null);
        if (k != null) return k;
        KeyGenerator g = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, STORE);
        g.init(new KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).setKeySize(256).build());
        return g.generateKey();
    }

    @Override
    public String load() {
        if (!file.exists()) return null;
        try (InputStream in = new FileInputStream(file)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] b = new byte[4096];
            for (int n; (n = in.read(b)) > 0; ) out.write(b, 0, n);
            byte[] raw = out.toByteArray();
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, Arrays.copyOf(raw, 12)));
            return new String(c.doFinal(raw, 12, raw.length - 12), StandardCharsets.UTF_8);
        } catch (Exception e) { return null; }
    }

    @Override
    public void save(String text) throws IOException {
        File tmp = new File(file.getPath() + ".tmp");
        try (FileOutputStream out = new FileOutputStream(tmp)) {
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.ENCRYPT_MODE, key()); // 系统自己选随机的 IV，12 字节
            out.write(c.getIV());
            out.write(c.doFinal(text.getBytes(StandardCharsets.UTF_8)));
            out.getFD().sync();
        } catch (GeneralSecurityException | RuntimeException e) { throw new IOException(e); }
        if (!tmp.renameTo(file)) throw new IOException("rename");
    }

    @Override
    public void clear() { file.delete(); }
}
