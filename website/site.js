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
