function requiredElement(selector: string) {
  const element = document.querySelector<HTMLElement>(selector);
  if (!element) {
    throw new Error(`Missing element ${selector}`);
  }
  return element;
}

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

const action = requiredElement('#action');
const deploy = requiredElement('#deploy');
const tabs = document.querySelectorAll<HTMLButtonElement>('[data-app]');
const examples = new Map<string, [string, string]>([
  ['worker', [action.textContent, deploy.textContent]],
  [
    'void',
    [
      '02 \u00a0 Build and deploy your Void app',
      'pnpm run build\nmyflare deploy . --void --host demo.localhost',
    ],
  ],
  [
    'static',
    [
      '02 \u00a0 Deploy this site with Git and Vite+',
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

const toast = requiredElement('.toast');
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
