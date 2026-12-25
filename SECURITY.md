# Security

If you find a way to read or change data without being on a workspace's member list, or to run
script in another member's browser, please report it privately through GitHub's
"Report a vulnerability" button on this repository's Security tab rather than opening a public issue.

How the app is protected is described in the README under "How it is protected" and "Access model".
The access rules are in `firestore.rules`. Each deployment is its own Firebase project: this
repository contains no keys and no deployment of its own.
