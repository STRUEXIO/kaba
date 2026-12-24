# Forms, rules and imports

[KaBa handbook](README.md) · [Deutsch](intake.de.md)

## Collect a catering request

1. Create a form on the board. Add required fields for event name and date, plus an optional message. Use a condition to show delivery details only when delivery is selected.

2. In the mapping choose Requests as destination. Use the event name for the card title. Map answers to compatible fields. Keep personal contact data off boards shared with guests.

3. Review access and submission limits before distributing the link. For limited places, test the last available place and the waitlist with sample responses. Check the submission and resulting card separately.

4. Open the form in a private window. Submit once without a required value, then submit a valid example. Expect one correct card and no access to the rest of the board from the form alone.

## Public attachments

Enable scanning before accepting public files. For the included scanner set the following values together. Recreate the stack, wait for the initial signature download and check scanner status as administrator. Test with a harmless small file. Keep uploads closed when the scanner is unavailable.

```dotenv
COMPOSE_PROFILES=virenscan
KABA_CLAMAV=clamav:3310
```

## Automate one action at a time

Open board automation. Choose a due-date trigger and add a Review label as the action. Limit the rule to relevant cards using the available conditions. Test with a short deadline and a control card. Check the result before adding a move action. Avoid pairs of rules that move a card back and forth. Use a manual card button for actions that require a decision.

## Move existing work

Use Trello import for an exported Trello board. For a spreadsheet choose **Excel / Planner / CSV** in card import. Begin with two rows in a test board, map the title column and confirm the target. Verify dates and text encoding before importing the full file. Repeated imports may duplicate tasks.

```csv
Title,Description
Photos,Select three images
Review,Check image credits
```

For a short list paste one task per line and check the proposed cards. For handover open board export and check the downloaded contents against the source. Keep a separate database and file backup.

---

[Views, planning and reporting](planning.md) · [Accounts, email, calendars and API](integrations.md)
