# 3D-Druck

3D-Druckverwaltung für TEC Station: Lehrkräfte reichen Modelldateien ein, das Druckteam prüft, genehmigt, druckt und dokumentiert die Abholung. Filamentbestand, Druckerwartung und die Modellvorschau im Browser sind Teil der Seite.

## Funktionen

- **Druckwarteschlange:** Aufträge nach Status filtern (alle, in Warteschlange, genehmigt, druckt, abgeschlossen, fehlgeschlagen) und als Druckteam per Drag-and-drop oder Alt+Pfeiltasten sortieren.
- **Neue Druckanfrage:** STL-, OBJ-, 3MF- oder G-Code-Datei mit Titel, Filament, Anzahl, Schichthöhe, Füllgrad, optionaler Grammangabe und Notiz einreichen. Die Datei wird beim Hochladen geprüft (Format, Größe, Dreiecke) und die Wartezeit geschätzt.
- **Druckauftrag:** Status, Warteschlangenposition, Drucker, Zeitplan, Filamentverbrauch, Abholcode und Ereignisprotokoll anzeigen. Druckteam und Administration genehmigen, starten, aktualisieren den Fortschritt, pausieren, schließen ab, melden Fehler, reihen fehlgeschlagene Aufträge erneut ein und buchen die Abholung.
- **Modellvorschau:** STL-, OBJ- und 3MF-Modelle werden lokal im Browser dargestellt (Ziehen zum Drehen, Scrollen zum Zoomen). Es wird kein externer Dienst aufgerufen. Die Originaldatei lässt sich herunterladen.
- **Filament:** Rollen mit Material, Farbe, Rollengröße, Restbestand, Warnschwelle und Preis anlegen, auffüllen und den Verbrauchsverlauf einsehen.
- **Drucker:** Drucker mit Bauraum, Wartungs- und Reinigungsintervall anlegen, Wartung, Reinigung und Düsenwechsel erfassen und ein Heartbeat-Token für die Druckerintegration erzeugen.
- **Auswertung und Hilfe:** Auftragsstatistiken sowie Verweise auf die 3D-Druck-Artikel im Hilfe-Center.

## Berechtigungen

- `prints.request`: Seite öffnen, eigene Aufträge einreichen und ansehen, Filamentliste lesen. Das Manifest setzt diese Berechtigung für die gesamte Erweiterung.
- `prints.manage`: Aufträge genehmigen, starten, fortsetzen, abschließen, Fehler melden, erneut einreihen und die Abholung buchen.
- `prints.configure`: Drucker und Filamentrollen verwalten, Wartung erfassen und Heartbeat-Tokens erzeugen.

## Kern und Erweiterung

- Die Seite liegt unter `#/plugins/3d-print` und `#/plugins/3d-print/:id`; die Navigation führt sie unter **Erweiterungen** als **3D-Druck**. Die Oberfläche, die Drucker-Proxy-Route und die Seitennavigation liegen im Paket.
- Datenbanktabellen (`print_jobs`, `print_events`, `printers`, `filaments`, `filament_transactions`), Dateiablage, Berechtigungen, Audit, Backup-Prüfung, Systemcheck sowie die Kern-APIs `/api/prints...`, `/api/printers...`, `/api/filaments...` und `/api/printer/heartbeat` bleiben im Kern. Dashboard, Kalender, „Mein Tag“, Suche, Auswertungen und Hinweise nutzen die Kerndaten unverändert weiter.
- Der Client liest und schreibt ausschließlich über den Plugin-Proxy `/api/plugins/3d-print/proxy/...` für `prints`, `printers` und `filaments`. Die Manifest-Berechtigung `prints.request` gilt für Client, Assets und Proxy; die Kern-APIs prüfen zusätzlich `prints.manage` und `prints.configure`. Druckaufträge und Dateien bleiben wie bisher nur für die erstellende Person und das Druckteam sichtbar.
- Die alten Pfade `#/prints` und `#/prints/:id` bleiben im Kern: Bei aktiver Erweiterung leiten sie inklusive Query und Kennung auf die Plugin-Seiten um, sonst zeigen sie einen Hinweis auf das fehlende Paket.
- Nach dem Entfernen bleiben Druckaufträge, Dateien, Drucker und Filamentdaten in der Datenbank erhalten. Ein erneutes Installieren stellt den Zugriff wieder her.

## Installation

Die Erweiterung wird als Release `3d-print-1.0.0.zip` veröffentlicht. Im Panel unter **Admin → Einstellungen → Erweiterungen** das Repository als GitHub-Link installieren:

`https://github.com/Gewinnernoah/tecstation-plugin-3d-print`

Alternativ auf dem Server (vorher stoppen):

```bash
bun run plugins -- install https://github.com/Gewinnernoah/tecstation-plugin-3d-print
```

Neue Releases werden im Panel automatisch erkannt und eingespielt. Die Update-Prüfung lässt sich dort oder mit `bun run plugins -- update` manuell starten.
