// Set only verified, publicly accessible HTTPS URLs. Keep private builds out of this file.
const urls = { windows: '', portable: '', mac: '', github: '' };

for (const link of document.querySelectorAll('[data-url]')) {
  const value = urls[link.dataset.url];
  if (!URL.canParse(value)) continue;
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password) continue;
  link.href = url.href;
  link.hidden = false;
  if (link.dataset.url !== 'github') {
    document.querySelector('#availability').textContent = 'Choose a download for your system above.';
  }
}

const play = document.querySelector('#play');
const demo = document.querySelector('#demo');
const caption = demo.querySelector('figcaption span');
const request = caption.textContent;
const added = document.querySelector('#addition');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

play.hidden = false;
play.addEventListener('click', async () => {
  play.disabled = true;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  caption.textContent = request;
  added.hidden = true;
  demo.className = 'listening';
  await wait(reduced ? 500 : 1800);
  demo.className = 'writing';
  caption.textContent = 'Updating your hiking list…';
  await wait(reduced ? 500 : 1000);
  added.hidden = false;
  demo.className = 'done';
  caption.textContent = 'Sunscreen added to Weekend hike.';
  play.querySelector('span').textContent = 'Replay example';
  play.disabled = false;
});
