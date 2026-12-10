# EVOLUTION GYM — starter app

This is a working installable PWA prototype with:
- Member registration
- Fee payment entries and payment history
- Dashboard totals
- WhatsApp reminder button (opens WhatsApp with a prefilled message)
- Local browser persistence
- PWA manifest and service worker

## Run locally
Use a local web server (not file://). For example, from this folder:
`python -m http.server 8000`
Then open `http://localhost:8000`.

## Install
For installation on Android and desktop, deploy the folder to an HTTPS host. Open the hosted URL in Chrome/Edge and choose Install app / Add to Home Screen. A valid icon set should be added before production publishing.

## Important: multi-device cloud sync is not active yet
This first version stores data in the current browser using localStorage. It does NOT sync between phones/laptops, provide staff accounts, or protect data with server-side access control yet. The included `supabase-schema.sql` is only a database starting point, not a complete secure setup.

Before real gym data:
1. Create a Supabase project.
2. Configure owner/staff authentication and gym-specific access policies (RLS).
3. Connect the app using the project's URL and anon key (never expose service-role keys).
4. Test separate owner/staff accounts and backup/restore.
5. Add proper PWA icons and deploy on HTTPS.

Do not use this prototype as the sole record of real member payments until cloud sync, permissions, and backups have been tested.
