# Deutsch / English

[English instructions](#english) · [Screenshots](#screenshots)

## Deutsch

Bei der ersten Nutzung wählt KaBa anhand der Browser- oder Gerätesprache Englisch oder Deutsch. Andere Sprachen fallen auf Deutsch zurück. Die Weboberfläche lässt sich bei der Anmeldung, in der Boardübersicht oder im Profil umstellen. Speichere offene Eingaben vorher. Der Wechsel lädt die Seite neu.

- Mit `/?lang=en` oder `/?lang=de` an deiner KaBa-Adresse legst du die Sprache für diesen Browser fest. Ein solcher Link überschreibt die bisherige Auswahl.
- In der mobilen App wechselst du die Sprache auf der Startseite vor der Anmeldung oder im Konto. Die App startet dafür neu.
- Unter Benachrichtigungen in der Web-App wählst du die Sprache für Benachrichtigungen per E-Mail und Push separat. Die Voreinstellung für bestehende Konten ist Deutsch.
- Eigene Kartentexte, Kommentare und gespeicherte Spaltennamen bleiben erhalten. Zum Ausprobieren einer englischen Vorlage zuerst die Sprache wechseln und dann ein neues Board anlegen.

## English

KaBa uses the browser or device language on first launch. English locales select English. Other locales default to German. Use the language selector on the sign-in screen, in the board overview or in your profile. Save edits first because switching languages reloads the page.

- Open your KaBa address with `/?lang=en` or `/?lang=de` to set the language for this browser. Such a link overrides the previous choice.
- On mobile, select the language on the welcome screen or in your account. The app restarts to apply the change.
- In the web app, open notification settings and choose **Email and push notification language** separately. Existing accounts default to German for these notifications.
- Your card text, comments and saved column names stay as written. To try an English template, switch languages before creating a new board.

## Screenshots

### Board

![English board showing work in progress in five columns](images/en/board.png)

### Card

![Card details in English](images/en/card.png)

### Timeline

![Timeline in English](images/en/timeline.png)

## Developer checks

Run `node tools/check-locales.mjs` to validate non-empty translations and numbered placeholders. Run `pnpm -r typecheck` and `pnpm -r build` after rebuilding the shared package. Use a disposable PostgreSQL database for the server suite. The browser test in `e2e/languages.mjs` requires a fresh local test instance with setup enabled. Set `KABA_E2E_SHOTS` to an empty directory for screenshot review. Never use a customer instance for fixtures.

### Reviewing changes

1. Update the English catalog in the package that owns the text. Keep numbered placeholders and template expressions such as `{{q:veranstaltung}}` intact. Translate visible names consistently in field and label references. Keep question IDs and stored answer IDs unchanged.
2. Run the locale checker from the repository root. It checks literal translation calls, argument counts and placeholders. It cannot judge tone or detect every hard-coded string.
3. Run `pnpm -r test` with a disposable test database. The English form tests create each built-in form, check references and simulate saved responses. Saved examples cannot include uploads. Separately check that real submissions still enforce required files.
4. Run the language browser test in both desktop and narrow layouts. Review the English navigation, board views, account and administration screens. Switch back to German and verify that user content is unchanged.
5. Before release, review the exported mobile apps on iOS and Android and inspect delivered notifications in each recipient language. A successful export alone does not verify native dialogs or notification delivery.
