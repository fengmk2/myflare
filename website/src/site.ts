function requiredElement(selector: string) {
  const element = document.querySelector<HTMLElement>(selector);
  if (!element) {
    throw new Error(`Missing element ${selector}`);
  }
  return element;
}

const appearance = requiredElement('.appearance');
const themeButtons = appearance.querySelectorAll<HTMLButtonElement>('[data-theme]');
const themeColor = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
const systemDark = window.matchMedia('(prefers-color-scheme: dark)');

function setTheme(theme = 'auto') {
  document.documentElement.dataset.nkzw = theme;
  for (const button of themeButtons) {
    button.setAttribute('aria-pressed', String(button.dataset.theme === theme));
  }
  if (themeColor) {
    themeColor.content = getComputedStyle(document.documentElement).backgroundColor;
  }
}

for (const button of themeButtons) {
  button.addEventListener('click', () => {
    setTheme(button.dataset.theme);
    try {
      localStorage.setItem('myflare-theme', button.dataset.theme ?? 'auto');
    } catch {
      // Keep the selection for this page when browser storage is unavailable.
    }
  });
}
window.addEventListener('storage', ({ key, newValue }) => {
  if (key === 'myflare-theme' || key === null) {
    setTheme(newValue === 'dark' || newValue === 'light' ? newValue : 'auto');
  }
});
systemDark.addEventListener('change', () => setTheme(document.documentElement.dataset.nkzw));
setTheme(document.documentElement.dataset.nkzw);
appearance.hidden = false;

const diagram = requiredElement('.diagram');
const motion = requiredElement('#motion');
motion.hidden = false;
motion.addEventListener('click', () => {
  const paused = diagram.classList.toggle('paused');
  motion.setAttribute('aria-label', paused ? 'Play animation' : 'Pause animation');
});
if ('IntersectionObserver' in window) {
  new IntersectionObserver(([entry]) => {
    diagram.classList.toggle('moving', entry.isIntersecting);
  }).observe(diagram);
} else {
  diagram.classList.add('moving');
}

const menu = requiredElement('#menu');
const nav = requiredElement('#nav');

function setMenu(open: boolean) {
  nav.classList.toggle('open', open);
  menu.setAttribute('aria-expanded', String(open));
  if (open && menu.matches(':focus-visible')) {
    nav.querySelector('a')?.focus();
  }
}

menu.addEventListener('click', () => setMenu(!nav.classList.contains('open')));
document.addEventListener('click', (event) => {
  if (!event.composedPath().includes(menu)) {
    setMenu(false);
  }
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && nav.classList.contains('open')) {
    setMenu(false);
    menu.focus();
  }
});

window.matchMedia('(max-width: 760px)').addEventListener('change', () => setMenu(false));

const action = requiredElement('#action');
const deploy = requiredElement('#deploy');
const tabs = document.querySelectorAll<HTMLButtonElement>('[data-app]');
const examples = new Map<string, [string, string]>([
  ['worker', [action.textContent, deploy.textContent]],
  [
    'void',
    ['Build and deploy your Void app', 'pnpm run build\nmyflare deploy . --void --host demo.localhost'],
  ],
  [
    'static',
    [
      'Deploy this site with Git and Vite+',
      [
        'git clone --depth 1 https://github.com/fengmk2/myflare.git &&',
        'cd myflare && vp install && vp build &&',
        'myflare deploy website --host demo.localhost',
      ].join('\n'),
    ],
  ],
]);

for (const tab of tabs) {
  const example = examples.get(tab.dataset.app ?? '');
  if (!example) {
    continue;
  }
  tab.addEventListener('click', () => {
    for (const item of tabs) {
      item.setAttribute('aria-pressed', String(tab === item));
    }
    [action.textContent, deploy.textContent] = example;
    deploy.scrollLeft = 0;
  });
}

const toast = requiredElement('.nkzw-notification');
let resetToast: number | undefined;
const resetIcons = new WeakMap<HTMLButtonElement, number>();

async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const input = document.createElement('textarea');
    input.value = text;
    input.style.position = 'fixed';
    input.style.opacity = '0';
    document.body.append(input);
    input.select();
    try {
      return document.execCommand('copy');
    } catch {
      return false;
    } finally {
      input.remove();
    }
  }
}

async function copyCommand(button: HTMLButtonElement) {
  const text = button.dataset.copy ?? requiredElement('#' + button.dataset.source).textContent;
  const success = await copy(text);
  const icon = button.querySelector('use');
  if (success && icon) {
    icon.setAttribute('href', '#tick');
    window.clearTimeout(resetIcons.get(button));
    resetIcons.set(
      button,
      window.setTimeout(() => icon.setAttribute('href', '#copy'), 1800),
    );
  }
  window.clearTimeout(resetToast);
  toast.dataset.tone = success ? 'success' : 'danger';
  toast.textContent = success ? 'Copied to clipboard' : 'Copy failed. Select the command to copy it.';
  resetToast = window.setTimeout(() => {
    toast.textContent = '';
  }, 2400);
}

for (const button of document.querySelectorAll<HTMLButtonElement>('[data-copy], [data-source]')) {
  button.addEventListener('click', () => {
    void copyCommand(button);
  });
}
