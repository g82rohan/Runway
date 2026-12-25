// Cross-screen entry points. Each screen module loads on demand, so one screen never
// imports another directly: import these instead.
export const openNewTask = (defaults) => import('./views/tasks.js').then((m) => m.openNewTask(defaults));
export const openNewProject = () => import('./views/tasks.js').then((m) => m.openNewProject());
export const openNewChannel = () => import('./views/chat.js').then((m) => m.openNewChannel());
export const openEventEditor = (eventOrDefaults) => import('./views/calendar.js').then((m) => m.openEventEditor(eventOrDefaults));
