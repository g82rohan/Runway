// Runs before first paint (plain script, not a module) so the saved theme applies without a flash.
(function () {
  var saved = localStorage.getItem('runway.theme');
  var dark = saved === 'dark' || (saved !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
})();
