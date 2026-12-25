// Firebase web config. These values identify the project and are safe to ship to the browser:
// access is enforced by firestore.rules, not by keeping this secret.
// While apiKey is empty the app runs in demo mode on localhost (data stays in this browser).
export const firebaseConfig = {
  apiKey: '',
  authDomain: '', // <project-id>.firebaseapp.com
  projectId: '',
  appId: '',
};

// Meetings connect browsers directly. On networks that block that (some offices and campuses), calls
// need a relay ("TURN") server. Add one here if calls fail to connect, for example:
//   { urls: 'turn:global.relay.metered.ca:443', username: '...', credential: '...' }
export const TURN_SERVERS = [];

export const APP_NAME = 'Runway';
export const ORG_NAME = 'Your team'; // shown next to the app name and on the sign-in screen
