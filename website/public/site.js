const menu = document.querySelector('#menu');
const nav = document.querySelector('#nav');

function setMenu(open) {
  nav.classList.toggle('open', open);
  menu.setAttribute('aria-expanded', String(open));
}

menu.addEventListener('click', () => setMenu(!nav.classList.contains('open')));
document.addEventListener('click', event => {
  if (!menu.contains(event.target)) setMenu(false);
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && nav.classList.contains('open')) {
    setMenu(false);
    menu.focus();
  }
});

const action = document.querySelector('#action');
const deploy = document.querySelector('#deploy');
const tabs = document.querySelectorAll('[data-app]');
const examples = {
  worker: [action.textContent, deploy.textContent],
  void: ['02   Build and deploy your Void app', 'npm run build\nmyflare deploy . --void --host demo.localhost'],
  static: ['02   Deploy a copy of this site', [
    'git clone --depth 1 https://github.com/fengmk2/myflare.git &&',
    'myflare deploy myflare/website --host demo.localhost',
  ].join('\n')],
};

for (const tab of tabs) {
  tab.addEventListener('click', () => {
    for (const item of tabs) item.setAttribute('aria-pressed', String(tab === item));
    [action.textContent, deploy.textContent] = examples[tab.dataset.app];
    deploy.scrollLeft = 0;
  });
}

const toast = document.querySelector('.toast');
let resetToast;
const resetIcons = new WeakMap();

async function copy(text) {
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

for (const button of document.querySelectorAll('[data-copy], [data-source]')) {
  button.addEventListener('click', async () => {
    const text = button.dataset.copy ?? document.getElementById(button.dataset.source).textContent;
    const success = await copy(text);
    if (success) {
      const icon = button.querySelector('use');
      icon.setAttribute('href', '#tick');
      clearTimeout(resetIcons.get(button));
      resetIcons.set(button, setTimeout(() => icon.setAttribute('href', '#copy'), 1800));
    }
    clearTimeout(resetToast);
    toast.textContent = success ? 'Copied to clipboard' : 'Copy failed. Select the command to copy it.';
    resetToast = setTimeout(() => { toast.textContent = ''; }, 2400);
  });
}
