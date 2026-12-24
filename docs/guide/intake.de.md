# Formulare, Regeln und Import

[KaBa-Handbuch](README.de.md) · [English](intake.md)

## Catering-Anfrage erfassen

1. Erstelle im Board ein Formular. Lege Pflichtfelder für Veranstaltung und Datum sowie eine optionale Nachricht an. Blende Lieferdetails über eine Bedingung nur bei gewünschter Lieferung ein.

2. Wähle in der Zuordnung den Eingang als Ziel. Verwende die Veranstaltung als Kartentitel. Ordne Antworten passenden Feldern zu. Halte persönliche Kontaktdaten aus Boards mit Gastzugriff heraus.

3. Prüfe Zugriff und Einsendegrenzen vor der Weitergabe. Teste bei begrenzten Plätzen den letzten Platz und die Warteliste mit Musterdaten. Kontrolliere die Einsendung und die erzeugte Karte getrennt.

4. Öffne das Formular in einem privaten Fenster. Lasse zuerst ein Pflichtfeld leer, sende danach ein gültiges Beispiel. Erwarte eine korrekte Karte und über das Formular allein keinen Zugriff auf das übrige Board.

## Öffentliche Anhänge

Aktiviere vor öffentlichen Dateiuploads die Virenprüfung. Setze für den enthaltenen Scanner beide Werte gemeinsam. Aktualisiere den Stack, warte auf den ersten Signaturdownload und prüfe als Administrator den Scannerstatus. Teste mit einer kleinen harmlosen Datei. Lass Uploads geschlossen, wenn der Scanner ausfällt.

```dotenv
COMPOSE_PROFILES=virenscan
KABA_CLAMAV=clamav:3310
```

## Schritte einzeln automatisieren

Öffne die Automatisierung im Board. Wähle einen Fristauslöser und füge als Aktion das Label Prüfung hinzu. Begrenze die Regel mit den verfügbaren Bedingungen. Teste mit kurzer Frist und einer Kontrollkarte. Prüfe das Ergebnis, bevor du eine Verschiebung ergänzt. Vermeide Regeln, die Karten hin und her schieben. Nutze bei Entscheidungen eine manuelle Kartenschaltfläche.

## Vorhandene Aufgaben übernehmen

Nutze für ein exportiertes Trello-Board den Trello-Import. Wähle für Tabellen **Excel / Planner / CSV** im Kartenimport. Beginne mit zwei Zeilen in einem Testboard, ordne die Titelspalte zu und bestätige das Ziel. Prüfe Datum und Zeichencodierung vor dem vollständigen Import. Wiederholungen können Aufgaben verdoppeln.

```csv
Title,Description
Photos,Select three images
Review,Check image credits
```

Für kurze Listen füge eine Aufgabe pro Zeile ein und prüfe die vorgeschlagenen Karten. Öffne zur Übergabe den Board-Export und vergleiche die heruntergeladenen Inhalte mit der Quelle. Sichere Datenbank und Dateien zusätzlich.

---

[Ansichten, Planung und Berichte](planning.de.md) · [Konten, E-Mail, Kalender und API](integrations.de.md)
