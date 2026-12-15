/**
 * 打印当前 2FA 的 otpauth 地址和终端二维码。
 * 用法：./run.sh qr
 *
 * 密钥来源与服务器一致：TOTP_SECRET → TOTP_SECRET_FILE → .run/totp-secret。
 * 密钥不存在时会生成一个（等同于首次启动），服务端重启后生效。
 */
import { createRequire } from 'node:module';
import { ensureTotpSecret, provisioningUri } from '../server/auth-2fa.js';

const require = createRequire(import.meta.url);
const qrcode = require('qrcode-terminal') as {
  generate(
    text: string,
    opts: { small?: boolean },
    cb: (qr: string) => void,
  ): void;
};

const secret = ensureTotpSecret();
const uri = provisioningUri(secret ?? undefined);
if (!uri) {
  console.error('无法读取或生成 2FA 密钥，请检查 .run/totp-secret / TOTP_SECRET');
  process.exit(1);
}

console.log('2FA otpauth URI:');
console.log(uri);
console.log('');
qrcode.generate(uri, { small: true }, (qr: string) => {
  // 左侧留两列空白，避免二维码贴边
  console.log(
    qr
      .split('\n')
      .map((line) => `  ${line}`)
      .join('\n'),
  );
});
