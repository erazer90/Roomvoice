# Roomvoice

Live-Durchsagen vom Handy auf **Sonos** und **Google Nest / Cast**, direkt im Heimnetz.
Es gibt keine Cloud, keine Aufnahme und keine Sprachassistenten. Du hältst den Knopf, sprichst, und es kommt aus den Lautsprechern.

```
Handy (Browser/PWA) ──WebSocket (PCM)──▶ Roomvoice-Server
                                           ├── UPnP/SOAP :1400 + WAV über HTTP ─────▶ Sonos
                                           ├── Cast v2 TLS :8009 + Opus/RTP (UDP) ──▶ Nest / Google Home
                                           └── Rückfall: MP3 über HTTP ─────────────▶ beide, TV-Geräte immer
```

## Was du erwarten kannst

| | |
|---|---|
| **Verzögerung** | Server rund 0,1 s (gemessen). Dazu kommt der Puffer im Lautsprecher: Nest/Cast-Audio 0,2 s über das Echtzeitprotokoll, Sonos per WAV Bruchteile einer Sekunde, je nach Modell und Firmware. Klappt der schnelle Weg nicht, schaltet Roomvoice für diesen Lautsprecher eine Stunde lang auf MP3 um. Das kostet beim Sonos rund 4 s. Das Log zeigt, welcher Weg läuft. |
| **Synchronität** | Sonos und Nest laufen **nicht synchron** zueinander. Beide im selben Raum ergeben ein Echo. Innerhalb einer Sonos-Gruppe oder einer Cast-Lautsprechergruppe läuft es synchron. |
| **Ablauf** | Taste drücken → „Verbinde…“ (Lautsprecher holen den Stream) → Gong → **LIVE** → loslassen → Lautsprecher spielen aus → vorheriger Zustand wird wiederhergestellt. |
| **Aufnahme** | Keine. Audio liegt nur im Arbeitsspeicher, maximal 0,5 s Rückpuffer pro Durchsage, und wird nie auf Datenträger geschrieben. |

## Installation in Home Assistant (empfohlen)

1. Einstellungen → Apps → App installieren → Menü oben rechts → Repositories → `https://github.com/erazer90/Roomvoice` hinzufügen. Für einen anderen Branch `#branchname` anhängen. Das Repo muss dafür öffentlich lesbar sein.
2. **Roomvoice** installieren, starten, „In Seitenleiste anzeigen“ einschalten.
3. Home Assistant über eine **https://**-Adresse öffnen, sonst sperrt der Browser das Mikrofon.

Die Anmeldung übernimmt Home Assistant. Jeder Benutzer deiner Instanz kann Durchsagen machen. Starten und Suchen erzeugen keinen Ton. Ton kommt nur, wenn jemand den Knopf hält.

Der Rest dieser Anleitung gilt für den Betrieb ohne Home Assistant.

## Voraussetzungen

- Ein Rechner, der dauerhaft im Heimnetz läuft (NAS, Raspberry Pi, Mini-PC) mit Docker, **im selben Netz/VLAN wie die Lautsprecher**.
- **Sonos S1:** UPnP ist das Steuerprotokoll von S1. Es ist nichts einzustellen.
  **Sicherheitshinweis:** Laut [Sonos Security Advisory 2025-0002](https://www.sonos.com/security-advisory-2025-0002) (25.08.2025) kann jedes Gerät im selben Netz über UPnP-Events die Zugangstoken angemeldeter Musikdienste auslesen. Bei S1 lässt sich das nicht per Update beheben. Sonos rät, nur vertrauenswürdige Geräte ins Netz der Lautsprecher zu lassen. Die Lücke besteht unabhängig von Roomvoice. Praktisch heißt das: Gäste ins isolierte Gäste-WLAN, Sonos und Roomvoice ins Heimnetz.
- **Sonos S2:** UPnP muss eingeschaltet sein (App: Konto → Datenschutz & Sicherheit → UPnP). Die oben genannte Lücke ist ab S2-Version 17.1.1 geschlossen.
- Google Nest / Google Home / Chromecast-Audio-Geräte: keine Einstellung nötig.

## Installation (Docker)

```bash
git clone <dieses Repo> roomvoice && cd roomvoice
mkdir -p data && sudo chown 1000:1000 data
# In docker-compose.yml mindestens ACCESS_PIN setzen, bei mehreren Netzwerkkarten auch ADVERTISE_IP.
docker compose up -d --build
docker compose logs -f
```

Das Log zeigt die Bedienadresse, z. B. `https://192.168.178.20:8443`, und den Link zum Heimnetz-Zertifikat.

`network_mode: host` ist Pflicht. Ohne ihn finden weder die Sonos-Suche (SSDP) noch die Cast-Suche (mDNS) etwas, und die Lautsprecher erreichen den Stream nicht.

Ohne Docker: Node.js ≥ 20, `ffmpeg` (mit libmp3lame) und `openssl` installieren, dann im Ordner `roomvoice/` `npm ci && npm start`.

## Handy einrichten (einmalig)

Browser geben das Mikrofon nur über HTTPS frei. Roomvoice erzeugt dafür eine eigene Heimnetz-CA.
Diese CA ist technisch auf private IP-Bereiche und Heimnetz-Namen (`.local`, `.lan`, `.home.arpa`, `.fritz.box` …) beschränkt (X.509 Name Constraints). Mit ihr lassen sich keine gültigen Zertifikate für öffentliche Websites ausstellen.

1. Im Handy-Browser `http://<server-ip>:8080/ca.crt` öffnen.
2. **iPhone:** Einstellungen → „Profil geladen“ → Installieren. Danach Einstellungen → Allgemein → Info → Zertifikatsvertrauenseinstellungen → „Roomvoice Heimnetz-CA“ einschalten.
   **Android:** Einstellungen → Sicherheit → Weitere Einstellungen → Verschlüsselung & Anmeldedaten → Zertifikat installieren → CA-Zertifikat. Die Menüs heißen je nach Hersteller etwas anders.
3. `https://<server-ip>:8443` öffnen, Mikrofon erlauben.
4. „Zum Home-Bildschirm hinzufügen“. Dann startet Roomvoice wie eine App.

Wer schon ein eigenes Zertifikat oder einen Reverse Proxy hat: `TLS_CERT`/`TLS_KEY` setzen oder `HTTPS_PORT=0` (UI dann über HTTP, TLS macht der Proxy).

## Bedienung

- **Halten zum Sprechen.** Mit „Einrasten“ reicht Tippen zum Starten und Stoppen. Am Desktop geht auch die Leertaste.
- Erst sprechen, wenn **LIVE** angezeigt wird. Vorher holen die Lautsprecher den Stream ab, dann folgt der Gong.
- Die Auswahl der Lautsprecher und die Lautstärke merkt sich das Handy.
- Es kann immer nur eine Durchsage gleichzeitig laufen. Andere Handys sehen „Andere Durchsage läuft“.
- Bricht die Verbindung ab oder geht die App in den Hintergrund, endet die Durchsage automatisch.

## Verhalten an den Lautsprechern

**Sonos**
- Vorher werden Quelle, Titel, Position, Lautstärke und Stummschaltung gesichert und danach wiederhergestellt. Lief Musik aus der Sonos-Warteschlange oder Radio, geht es dort weiter.
- Ist ein Raum **Gruppenkoordinator**, hört die ganze Gruppe die Durchsage. Die UI zeigt „spielt mit: …“.
- Ist ein Raum **Gruppenmitglied**, wird er für die Durchsage kurz aus der Gruppe gelöst und danach wieder eingegliedert.
- Liefen vorher Spotify Connect oder AirPlay, lassen sich diese nicht fortsetzen. Die UI zeigt dann einen Hinweis.

**Google Nest / Cast**
- Lautstärke wird gesichert und wiederhergestellt.
- Lief vorher eine andere App (Spotify, YouTube Music …), wird sie durch die Durchsage beendet. Cast erlaubt Dritten nicht, fremde Sitzungen fortzusetzen. Die UI zeigt das an.
- **Lautsprechergruppen** aus der Google-Home-App erscheinen als eigener Eintrag und spielen synchron.

## Konfiguration

| Variable | Standard | Bedeutung |
|---|---|---|
| `ACCESS_PIN` | leer | PIN für App und API. **Setzen**, sonst kann jeder im WLAN Durchsagen machen. |
| `ADVERTISE_IP` | automatisch | IP, unter der die Lautsprecher den Server erreichen. |
| `PUBLIC_HOSTS` | leer | Zusätzliche Hostnamen fürs Zertifikat, z. B. `nas.fritz.box`. |
| `HTTPS_PORT` / `HTTP_PORT` | 8443 / 8080 | Bedienung / Stream für Lautsprecher. |
| `ANNOUNCE_VOLUME` | 45 | Standard-Durchsagelautstärke (0–100). Pro Handy änderbar. |
| `CHIME` | on | `off` schaltet den Gong ab. |
| `FAST` | on | `off` schaltet die schnellen Wege ab, alles läuft per MP3. |
| `CAST_DELAY_MS` | 200 | Puffer im Nest. Höher bei Aussetzern im WLAN. |
| `BITRATE_KBPS` | 320 | MP3-Bitrate (mono) im Rückfallweg. Hoch, weil die Lautsprecher dann schneller anfangen. |
| `CONNECT_TIMEOUT_MS` | 5000 | So lange wird höchstens auf die Lautsprecher gewartet. |
| `TAIL_MS` | 1500 | Reserve nach dem Loslassen, zusätzlich zum gemessenen Gerätepuffer. |
| `MAX_SESSION_MS` | 180000 | Sicherheitsabschaltung. |
| `SONOS_HOSTS` | leer | Feste Sonos-IP(s), wenn SSDP nicht durchkommt. Eine reicht. |
| `CAST_HOSTS` | leer | Feste Cast-Geräte: `Name=IP[:Port]`, kommagetrennt. |
| `DISCOVERY` | on | `off` = nur feste Geräte. |
| `TLS_CERT` / `TLS_KEY` | leer | Eigenes Zertifikat statt Heimnetz-CA. |
| `LOG_LEVEL` | info | `debug` zeigt jeden Steuerbefehl. |

Kommen neue Hostnamen hinzu, die nicht unter die Heimnetz-Domains fallen: `data/tls` löschen, neu starten, CA neu installieren.

## Fehlersuche

| Symptom | Ursache / Lösung |
|---|---|
| Keine Lautsprecher gefunden | `network_mode: host` fehlt, Server in anderem VLAN, oder Multicast blockiert. Dann `SONOS_HOSTS` / `CAST_HOSTS` setzen. |
| Sonos: „HTTP 403“ oder Verbindung abgelehnt | S2: UPnP in der Sonos-App aus. S1: Gerät aus oder in anderem Netz. |
| Log: „Topologie nicht verfügbar“ | Ältere Firmware. Roomvoice findet die Räume trotzdem, zeigt aber keine Gruppeninfo an. |
| Lautsprecher bleibt bei „puffert“ | Gerät erreicht `http://ADVERTISE_IP:8080` nicht. IP prüfen, Firewall auf dem Server prüfen. |
| Satzanfang fehlt | Erst bei **LIVE** sprechen. Gong ggf. anlassen, er überbrückt das Anlaufen. |
| Knackser oder Aussetzer am Nest | WLAN zu schwach für 0,2 s Puffer. `CAST_DELAY_MS` auf 400 setzen. |
| Satzende fehlt | `TAIL_MS` erhöhen. |
| Mikrofon gesperrt | Seite nicht über HTTPS geöffnet oder CA nicht vertraut. |

## Entwicklung

```bash
cd roomvoice
npm install
npm test          # Unit-Tests + End-to-End mit simuliertem Sonos (SOAP) und simuliertem Cast-Gerät (TLS)
LOG_LEVEL=debug npm start
```

Aufbau (unter `roomvoice/`): `src/audio.js` (Echtzeittakt, Jitterpuffer, WAV, ffmpeg), `src/announcer.js` (Ablauf einer Durchsage), `src/sonos/*` (UPnP), `src/cast/*` (Cast-v2-Protokoll und Echtzeit-Audio, Opus über `opusscript`), `public/*` (PWA).
