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

// Invitation emails. With these three values from an EmailJS account (emailjs.com, free plan),
// adding someone sends them the invitation automatically. While they are empty, a ready-to-send
// draft opens in the inviter's mail app instead. The public key is meant to be shipped to the
// browser; restrict it to this site's address under Account, Security in EmailJS.
// The template receives: to_email, org, inviter_name, inviter_email, link, role.
export const EMAILJS = { serviceId: '', templateId: '', publicKey: '' };

// Google Calendar mirror: copies the calendar (events and task due dates) into a calendar in each
// person's own Google Calendar, named after ORG_NAME and APP_NAME. Before turning it on, enable the
// "Google Calendar API" for the Firebase project in the Google Cloud console (APIs and services),
// or the first sync is refused. See "Google Calendar" in the README.
export const GOOGLE_CALENDAR = false;

export const APP_NAME = 'Runway';
export const ORG_NAME = 'Your team'; // shown next to the app name and on the sign-in screen
