const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const line = document.querySelector('b');
const output = document.querySelector('output');
const edit = 'return roundCents(sum)';
let timer;
function replay() {
  clearInterval(timer);
  let length = 0;
  line.textContent = '';
  output.textContent = 'Replaying…';
  function tick() {
    length = reduced.matches ? edit.length : length + 1;
    line.textContent = edit.slice(0, length);
    if (length === edit.length) {
      clearInterval(timer);
      output.textContent = '1 edit applied';
    }
  }
  timer = setInterval(tick, 65);
  tick();
}
document.querySelector('button').addEventListener('click', replay);
replay();

const stack = document.querySelector('.stack');
document.querySelector('.stage').addEventListener('pointermove', event => {
  if (reduced.matches || event.pointerType !== 'mouse') return;
  const box = event.currentTarget.getBoundingClientRect();
  stack.style.setProperty('--x', (14 - 12 * (event.clientY - box.top) / box.height) + 'deg');
  stack.style.setProperty('--y', (-18 + 14 * (event.clientX - box.left) / box.width) + 'deg');
});
const observer = new IntersectionObserver(entries => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    observer.unobserve(entry.target);
    if (!reduced.matches) entry.target.animate([
      { opacity: 0, transform: 'translateY(42px)' },
      { opacity: 1, transform: 'translateY(0)' }
    ], { duration: 720, easing: 'cubic-bezier(.2,.7,.2,1)' });
  }
});
document.querySelectorAll('.story h2, .story p').forEach(element => observer.observe(element));
