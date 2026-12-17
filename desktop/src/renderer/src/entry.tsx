// One page, two hosts: the desktop app reaches this page with the preload bridge in place, the browser
// console does not. Only the desktop has the tray and the global quick add, so only it boots main.tsx;
// the browser keeps the plain web entry it always had.
if (window.kepler) {
  void import('./main');
} else {
  void import('./webMain');
}
