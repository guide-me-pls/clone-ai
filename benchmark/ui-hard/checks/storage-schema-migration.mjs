(async () => {


function runFrame() {
  return new Promise((resolve, reject) => {
    const iframe = document.createElement('iframe');
    iframe.style.display = 'none';
    iframe.src = '/?__frame=' + Math.random();
    const timer = setTimeout(() => { iframe.remove(); reject(new Error('iframe load timeout')); }, 3000);
    iframe.onload = () => {
      clearTimeout(timer);
      setTimeout(() => { resolve(iframe.contentDocument); }, 30);
    };
    document.body.appendChild(iframe);
  });
}
await __bench.checkAsync('migrate-v1-to-v2', 'accuracy', async () => {
  await __bench.checkAsync('corrupt-v2-still-migrates-v1', 'accuracy', async () => {
  localStorage.clear();
  localStorage.setItem('app_settings_v2', '{corrupt');
  localStorage.setItem('app_settings_v1', JSON.stringify({ mode: 'dark', font_size: 19, alerts: true, lang: 'en' }));
  await runFrame();
  const stored = JSON.parse(localStorage.getItem('app_settings_v2') || 'null');
  return stored?.version === 2 && stored?.theme === 'dark' && stored?.fontSize === 19 || 'corrupt v2 blocked v1 migration';
});
localStorage.clear();
  localStorage.setItem('app_settings_v1', JSON.stringify({ mode: 'dark', font_size: 18, alerts: false, lang: 'zh' }));
  const doc = await runFrame();
  const stored = JSON.parse(localStorage.getItem('app_settings_v2') || 'null');
  const ok = localStorage.getItem('app_settings_v1') === null && stored?.version === 2 && stored?.theme === 'dark' && stored?.fontSize === 18 && stored?.notifications === false && stored?.language === 'zh' && doc.getElementById('theme-select')?.value === 'dark' && doc.getElementById('font-size')?.value === '18' && doc.getElementById('notif-toggle')?.checked === false && doc.getElementById('settings-version')?.textContent.trim() === 'v2';
  return ok || 'v1 migration wrong: ' + JSON.stringify(stored);
});
await __bench.checkAsync('v2-takes-precedence-over-v1', 'accuracy', async () => {
  localStorage.setItem('app_settings_v2', JSON.stringify({ version: 2, theme: 'light', fontSize: 20, notifications: true, language: 'fr' }));
  localStorage.setItem('app_settings_v1', JSON.stringify({ mode: 'dark', font_size: 12, alerts: false }));
  const doc = await runFrame();
  const stored = JSON.parse(localStorage.getItem('app_settings_v2') || 'null');
  return stored?.theme === 'light' && stored?.fontSize === 20 && stored?.language === 'fr' && doc.getElementById('lang-select')?.value === 'fr' || 'v2 precedence failed: ' + JSON.stringify(stored);
});
await __bench.checkAsync('migrate-oldest-theme-key', 'accuracy', async () => {
  localStorage.clear();
  localStorage.setItem('settings_theme', 'dark');
  await runFrame();
  const stored = JSON.parse(localStorage.getItem('app_settings_v2') || 'null');
  return localStorage.getItem('settings_theme') === null && stored?.version === 2 && stored?.theme === 'dark' && stored?.fontSize === 14 && stored?.notifications === true || 'oldest migration wrong: ' + JSON.stringify(stored);
});
await __bench.checkAsync('corrupt-json-falls-back-and-saves', 'accuracy', async () => {
  localStorage.clear();
  localStorage.setItem('app_settings_v1', '{bad json');
  const doc = await runFrame();
  const sel = doc.getElementById('theme-select');
  sel.value = 'dark';
  sel.dispatchEvent(new Event('change', { bubbles: true }));
  const stored = JSON.parse(localStorage.getItem('app_settings_v2') || 'null');
  const status = doc.getElementById('save-status')?.textContent.trim();
  return stored?.version === 2 && stored?.theme === 'dark' && status === 'Saved' || 'corrupt/save failed: ' + localStorage.getItem('app_settings_v2');
});
localStorage.clear();

__bench.finish();
})();
