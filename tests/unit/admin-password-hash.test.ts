import { describe, expect, test } from 'bun:test';
import { hashAdminPassword, verifyConfiguredSecret } from '@/services/admin-auth';

describe('admin 密码 scrypt 哈希校验', () => {
  test('生成的哈希不含 $ 且校验正确密码通过、错误密码拒绝', () => {
    const hashed = hashAdminPassword('MySecret@123');
    expect(hashed.startsWith('scrypt:')).toBe(true);
    expect(hashed.includes('$')).toBe(false);
    expect(verifyConfiguredSecret('MySecret@123', hashed)).toBe(true);
    expect(verifyConfiguredSecret('WrongPassword', hashed)).toBe(false);
  });

  test('格式损坏的 scrypt 字符串直接拒绝', () => {
    expect(verifyConfiguredSecret('anything', 'scrypt:bad')).toBe(false);
    expect(verifyConfiguredSecret('anything', 'scrypt:salt:not-hex!')).toBe(false);
  });

  test('兼容旧明文配置', () => {
    expect(verifyConfiguredSecret('plain-pass', 'plain-pass')).toBe(true);
    expect(verifyConfiguredSecret('other', 'plain-pass')).toBe(false);
  });
});
