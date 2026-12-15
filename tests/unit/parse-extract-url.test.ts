import { describe, expect, test } from 'bun:test';
import { extractUrl } from '@/routes/parse.routes';

describe('extractUrl（分享口令提取）', () => {
  test('纯链接原样返回', () => {
    expect(extractUrl('https://v.douyin.com/SeoWYtTH2fU/')).toBe('https://v.douyin.com/SeoWYtTH2fU/');
  });

  test('前后均有中文和口令杂项时提取中间链接', () => {
    const raw =
      '3.58 复制打开抖音，看看【编剧蓝羽生拉片计划的作品】除害里藏着三个周处！ https://v.douyin.com/UPB-H3I6nkI/ :9pm Zzg:/ 10/06 K@j.Cu';
    expect(extractUrl(raw)).toBe('https://v.douyin.com/UPB-H3I6nkI/');
  });

  test('小红书分享口令前后带文字与标点时正确剥离', () => {
    const raw = '全球支付巨头，享誉全球的第二大海外卡组织（https://xhslink.com/o/2zZQozSNgqF），复制后打开【小红书】！';
    expect(extractUrl(raw)).toBe('https://xhslink.com/o/2zZQozSNgqF');
  });
});
