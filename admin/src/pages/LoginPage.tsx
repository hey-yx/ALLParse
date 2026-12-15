import { track } from '../lib/track';
import { useCallback, useEffect, useState } from 'react';
import { Button } from '@umami/react-zen';
import { fetchAdminCaptcha, loginAdmin, type AdminMe } from '../lib/api';
import { IconEye, IconEyeOff, IconMoon, IconRefresh, IconSun } from '../components/Icons';

export function LoginPage({
  onSuccess,
  theme,
  onToggleTheme,
}: {
  onSuccess: (session: AdminMe) => void;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
}) {
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [captchaToken, setCaptchaToken] = useState('');
  const [captchaImage, setCaptchaImage] = useState('');
  const [captchaCode, setCaptchaCode] = useState('');
  const [captchaLoading, setCaptchaLoading] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [shakeKey, setShakeKey] = useState(0);

  const refreshCaptcha = useCallback(async () => {
    setCaptchaLoading(true);
    try {
      const next = await fetchAdminCaptcha();
      setCaptchaToken(next.captchaToken);
      setCaptchaImage(next.image);
      setCaptchaCode('');
    } catch {
      setCaptchaToken('');
      setCaptchaImage('');
    } finally {
      setCaptchaLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshCaptcha();
  }, [refreshCaptcha]);

  function triggerError(message: string) {
    setError(message);
    setShakeKey((k) => k + 1);
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!username.trim() || !password) {
      triggerError('请填写账号和密码后再登录。');
      return;
    }
    if (!captchaToken || !captchaCode.trim()) {
      triggerError('请输入右侧图形验证码后再登录。');
      return;
    }
    setLoading(true);
    setError('');
    try {
      const res = await loginAdmin({
        username: username.trim(),
        password,
        captchaToken,
        captchaCode: captchaCode.trim(),
      });
      track('管理台登录', { 结果: '成功' });
      onSuccess(res);
    } catch (err) {
      track('管理台登录', { 结果: '失败' });
      triggerError(err instanceof Error ? err.message : '登录失败，请检查凭据后重试。');
      void refreshCaptcha();
    } finally {
      setLoading(false);
    }
  }

  const isDark = theme === 'dark';

  return (
    <div className="login-shell">
      <div className="sheet login-sheet">
        <form className="login-main" onSubmit={(e) => void submit(e)} noValidate>
          <div className="login-main__head">
            <div>
              <h2 className="login-main__title">管理员登录</h2>
              <p className="login-main__sub">验证账号凭据与图形验证码后进入</p>
            </div>
            <button
              type="button"
              className="rail-theme login-theme-btn"
              onClick={onToggleTheme}
              aria-label={isDark ? '切换到浅色' : '切换到深色'}
              title={isDark ? '切换到浅色' : '切换到深色'}
            >
              <span key={theme} className="icon-swap-item">
                {isDark ? <IconSun size={14} /> : <IconMoon size={14} />}
              </span>
            </button>
          </div>

          <div className="login-card__fields">
            <label className="field">
              <span className="field__label">账号</span>
              <input
                className="text-input"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                autoComplete="username"
                aria-invalid={Boolean(error && !username.trim())}
                autoFocus
              />
            </label>

            <label className="field">
              <span className="field__label">密码</span>
              <div className="password-wrap">
                <input
                  className="text-input"
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete="current-password"
                  placeholder="输入管理台密码"
                  aria-invalid={Boolean(error && !password)}
                />
                <button
                  type="button"
                  className="password-toggle"
                  onClick={() => setShowPassword((prev) => !prev)}
                  aria-label={showPassword ? '隐藏密码' : '显示密码'}
                  title={showPassword ? '隐藏密码' : '显示密码'}
                >
                  <span key={showPassword ? 'hide' : 'show'} className="icon-swap-item">
                    {showPassword ? <IconEyeOff size={14} /> : <IconEye size={14} />}
                  </span>
                </button>
              </div>
            </label>

            <label className="field">
              <span className="field__label">图形验证码</span>
              <div className="captcha-row">
                <input
                  className="text-input captcha-input mono"
                  value={captchaCode}
                  onChange={(e) => {
                    setCaptchaCode(e.target.value.toUpperCase());
                    if (error) setError('');
                  }}
                  placeholder="输入右侧 4 位字符"
                  maxLength={6}
                  autoComplete="off"
                  spellCheck={false}
                  aria-invalid={Boolean(error && !captchaCode.trim())}
                />
                <button
                  type="button"
                  className="captcha-box"
                  onClick={() => void refreshCaptcha()}
                  disabled={captchaLoading}
                  title="点击刷新图形验证码"
                  aria-label="点击刷新图形验证码"
                >
                  {captchaImage ? (
                    <img src={captchaImage} alt="图形验证码" className="captcha-box__img" />
                  ) : (
                    <span className="captcha-box__placeholder">
                      {captchaLoading ? '加载中…' : '点击重试'}
                    </span>
                  )}
                  <span className="captcha-box__refresh" aria-hidden>
                    <IconRefresh size={12} />
                  </span>
                </button>
              </div>
            </label>

            {error && (
              <p key={shakeKey} className="field__error login-error-shake" role="alert" aria-live="polite">
                {error}
              </p>
            )}
          </div>

          <Button
            type="submit"
            disabled={loading || !captchaToken || !captchaCode.trim()}
            className="login-card__submit"
          >
            {loading ? '正在验证凭据…' : '登录管理台'}
          </Button>
        </form>
      </div>
    </div>
  );
}
