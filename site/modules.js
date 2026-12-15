// Week modules: the subpages of each week (Readings, Videos, Slides, ... and
// added types such as Lab or Kahoot).
//
// Each week has an ordered list of modules in the course's shared data,
// G.mods[weekKey] = [{ id, type, title, ...settings }]. A week without a list
// has the built-in six (Readings, Slides, Videos, Practice, Quiz and the
// week's interactive page), whose ids are their types. Staff add, remove,
// rename and reorder a week's modules on its Overview.
//
// A module type registers itself here before app.js loads:
//
//   pupModules.register('lab', {
//     name: 'Lab',                       // default tab name
//     about: 'One line for the Add a module menu',
//     overview(mod, api) -> text         // short line on the week Overview card
//     settings(mod, api) -> html         // optional: staff settings form fields
//     readSettings(mod, formEl, api)     // optional: copy the form into mod
//     render(mod, el, api)               // draws the module's page into el
//     pending(api) -> number             // optional: items waiting in Grading
//     grading(el, api)                   // optional: draws a Grading section
//     seed: { courses: ['slug'], week: 'last', with: { ...settings } }   // optional: on by default
//     theme: 'dark'                      // optional: hold the page in this theme while open
//   });
//
// api (from app.js): { weekKey, weekIndex, staff, lead, me, course, esc, modal,
// closeM, itag, when, state(mod) ('open'|'locked'|'hidden'), isOpen(mod),
// saveMod(mod) (persist settings changed inside render), render() }.
(() => {
'use strict';
const TYPES = new Map();
window.pupModules = {
  register(type, def) {
    if (!/^[a-z][a-z0-9]*$/.test(type)) throw new Error('module type must be lowercase letters and digits');
    TYPES.set(type, { name: type, about: '', ...def, type });
  },
  get(type) { return TYPES.get(type); },
  types() { return [...TYPES.values()]; },
  newId(type) { return type + '-' + Math.random().toString(36).slice(2, 8); },
};
})();
