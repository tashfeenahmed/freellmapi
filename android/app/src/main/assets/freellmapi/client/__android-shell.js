window.__FREEAPI_DESKTOP__ = true;
window.__FREEAPI_PLATFORM__ = 'android';
window.__FREEAPI_VERSION__ = "2.0.3";
window.__FREEAPI_SESSION__ = async () => {
  const res = await fetch('/api/auth/desktop-session', { method: 'POST' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const data = await res.json();
  return data.token;
};
