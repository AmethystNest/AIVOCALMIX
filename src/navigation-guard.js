/* Navigation Guard v80-D4
   Independent of DSP initialization. It is installed before the main app script so
   tabs remain usable even if a later audio/UI initializer throws an exception. */
(function () {
  // D504: the screens' steps, so the step bar and the sub-tab row also work
  // when the app script did not start.
  var STEPS = { home: 'source', upload: 'source', analysis: 'source', mix: 'finish', preview: 'finish', fx: 'finish', export: 'export' };
  var FIRST = { source: 'home', finish: 'mix', export: 'export' };
  function syncSteps(name) {
    var step = STEPS[name] || 'source';
    document.querySelectorAll('.step-btn').forEach(function (el) {
      el.classList.toggle('active', el.dataset.step === step);
    });
    document.querySelectorAll('.tab-btn').forEach(function (el) {
      el.classList.toggle('in-step', el.dataset.step === step);
    });
  }
  function switchTab(name) {
    if (!name) return;
    syncSteps(name);
    document.body.dataset.screen = name;
    document.querySelectorAll('.screen').forEach(function (el) {
      el.classList.toggle('active', el.dataset.screen === name);
    });
    document.querySelectorAll('.tab-btn').forEach(function (el) {
      el.classList.toggle('active', el.dataset.screen === name);
    });
    try { window.scrollTo(0, 0); } catch (_) {}
    document.documentElement.scrollTop = 0;
    document.body.scrollTop = 0;
    // If the full app initialized successfully, let it add readiness notices/redraws.
    if (typeof window.showScreen === 'function' && window.showScreen !== switchTab) {
      try { window.showScreen(name); } catch (_) {}
    }
  }
  window.__vmEmergencyShowScreen = switchTab;
  document.addEventListener('click', function (ev) {
    var step = ev.target && ev.target.closest ? ev.target.closest('.step-btn') : null;
    if (step) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      if (typeof window.vmOpenStep === 'function') {
        try { window.vmOpenStep(step.dataset.step); return; } catch (_) {}
      }
      switchTab(FIRST[step.dataset.step] || 'home');
      return;
    }
    var btn = ev.target && ev.target.closest ? ev.target.closest('.tab-btn') : null;
    if (!btn) return;
    ev.preventDefault();
    ev.stopImmediatePropagation();
    switchTab(btn.dataset.screen);
  }, true);
})();
