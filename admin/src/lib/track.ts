// Umami 埋点：事件名与属性统一使用中文；脚本未加载（本地开发 / 被拦截）时静默忽略。
type UmamiWindow = Window & {
  umami?: { track: (name: string, data?: Record<string, string | number | boolean>) => void };
};

export function track(event: string, data?: Record<string, string | number | boolean>) {
  try {
    (window as UmamiWindow).umami?.track(event, data);
  } catch {
    // ignore
  }
}

export const PAGE_NAMES: Record<string, string> = {
  overview: '概览',
  bench: '测试台',
  test: '测试台',
  keys: '密钥管理',
  metrics: '运行指标',
  status: '服务状态',
  api: '接口文档',
  settings: '设置',
};
