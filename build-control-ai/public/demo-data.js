(() => {
  const dateOffset = (days) => {
    const date = new Date()
    date.setDate(date.getDate() + days)
    return date.toISOString().slice(0, 10)
  }

  window.createBuildControlDemoData = () => ({
    companyMode: 'demo',
    companyName: 'Musterbau Beispiel GmbH',
    demoCompanyName: 'Musterbau Beispiel GmbH',
    isDemoData: true,
    projects: [
      { id: 'demo-project-housing', name: 'Neubau Wohnanlage', city: 'München', progress: 72, value: 2450000, manager: 'Max Schmidt', customer: 'Wohnbau GmbH', workScope: 'Neubau mit 24 Wohneinheiten', status: 'Aktiv', startDate: dateOffset(-150), endDate: dateOffset(48) },
      { id: 'demo-project-west', name: 'Bürogebäude West', city: 'Hamburg', progress: 58, value: 980000, manager: 'Anna König', customer: 'Westpark Immobilien', workScope: 'Büroausbau und Gebäudetechnik', status: 'Aktiv', startDate: dateOffset(-100), endDate: dateOffset(75) },
      { id: 'demo-project-altbau', name: 'Sanierung Altbau', city: 'Berlin', progress: 44, value: 385000, manager: 'Tim Berger', customer: 'Familie Schneider', workScope: 'Altbausanierung mit Innenausbau', status: 'Verzögert', startDate: dateOffset(-90), endDate: dateOffset(20) },
      { id: 'demo-project-house', name: 'Einfamilienhaus', city: 'Stuttgart', progress: 81, value: 620000, manager: 'Max Schmidt', customer: 'Familie Wagner', workScope: 'Rohbau und Dacharbeiten', status: 'Aktiv', startDate: dateOffset(-120), endDate: dateOffset(32) },
    ],
    employees: [
      { id: 'demo-emp-max', name: 'Max Müller', role: 'Vorarbeiter', project: 'Neubau Wohnanlage', today: '7h 35m', week: '38h 20m', status: 'Vor Ort', rate: 32 },
      { id: 'demo-emp-ali', name: 'Ali Demir', role: 'Elektriker', project: 'Bürogebäude West', today: '7h 20m', week: '37h 45m', status: 'Vor Ort', rate: 28 },
      { id: 'demo-emp-tim', name: 'Tim Schneider', role: 'Maurer', project: 'Sanierung Altbau', today: '8h 00m', week: '40h 10m', status: 'Vor Ort', rate: 26 },
      { id: 'demo-emp-leon', name: 'Leon Weber', role: 'Auszubildender', project: 'Neubau Wohnanlage', today: '4h 15m', week: '22h 30m', status: 'Pause', rate: 15.5 },
      { id: 'demo-emp-markus', name: 'Markus Braun', role: 'Installateur', project: 'Einfamilienhaus', today: '7h 10m', week: '35h 20m', status: 'Vor Ort', rate: 29 },
      { id: 'demo-emp-lukas', name: 'Lukas Fischer', role: 'Dachdecker', project: '–', today: '0h 00m', week: '0h 00m', status: 'Krank', rate: 27 },
      { id: 'demo-emp-stefan', name: 'Stefan König', role: 'Zimmerer', project: 'Bürogebäude West', today: '7h 45m', week: '39h 15m', status: 'Vor Ort', rate: 30 },
    ],
    materials: [
      { id: 'demo-mat-cement', name: 'Zement CEM II 32,5 R', category: 'Baustoffe', stock: 48, min: 100, unit: 'Sack', location: 'Hauptlager', unitCost: 8.5 },
      { id: 'demo-mat-concrete', name: 'Beton B25', category: 'Baustoffe', stock: 12, min: 20, unit: 'm³', location: 'Bürogebäude West', unitCost: 145 },
      { id: 'demo-mat-cable', name: 'Kabel NYM-J 3x1,5', category: 'Elektromaterial', stock: 45, min: 100, unit: 'm', location: 'Hauptlager', unitCost: 1.4 },
      { id: 'demo-mat-osb', name: 'OSB Platte 18mm', category: 'Holz & Platten', stock: 22, min: 50, unit: 'Stück', location: 'Hauptlager', unitCost: 18 },
      { id: 'demo-mat-timber', name: 'Holzlatte 4x6 cm', category: 'Holz & Platten', stock: 120, min: 50, unit: 'm', location: 'Neubau Wohnanlage', unitCost: 2.2 },
      { id: 'demo-mat-screws', name: 'Schrauben 4x50', category: 'Befestigung', stock: 1250, min: 500, unit: 'Stück', location: 'Hauptlager', unitCost: 0.08 },
      { id: 'demo-mat-wool', name: 'Dämmwolle 10cm', category: 'Baustoffe', stock: 15, min: 20, unit: 'Rolle', location: 'Hauptlager', unitCost: 24 },
      { id: 'demo-mat-paint', name: 'Farbe Weiß 10L', category: 'Farben & Chemie', stock: 8, min: 10, unit: 'Eimer', location: 'Sanierung Altbau', unitCost: 32 },
    ],
    materialUsage: [
      { id: 'demo-usage-concrete', material: 'Beton B25', quantity: 18, unit: 'm³', unitCost: 145, totalCost: 2610, date: dateOffset(-1), project: 'Neubau Wohnanlage', employee: 'Max Müller' },
      { id: 'demo-usage-cable', material: 'Kabel NYM-J 3x1,5', quantity: 75, unit: 'm', unitCost: 1.4, totalCost: 105, date: dateOffset(-2), project: 'Bürogebäude West', employee: 'Ali Demir' },
      { id: 'demo-usage-wool', material: 'Dämmwolle 10cm', quantity: 6, unit: 'Rolle', unitCost: 24, totalCost: 144, date: dateOffset(-3), project: 'Sanierung Altbau', employee: 'Tim Schneider' },
    ],
    invoices: [
      { id: 'demo-invoice-0458', number: '2026-0458', customer: 'Wohnbau GmbH', project: 'Neubau Wohnanlage', amount: 18450, due: dateOffset(-4), status: 'Überfällig' },
      { id: 'demo-invoice-0457', number: '2026-0457', customer: 'Familie Schneider', project: 'Sanierung Altbau', amount: 12800, due: dateOffset(8), status: 'Offen' },
      { id: 'demo-invoice-0456', number: '2026-0456', customer: 'Westpark Immobilien', project: 'Bürogebäude West', amount: 24800, due: dateOffset(-18), status: 'Bezahlt' },
      { id: 'demo-invoice-0455', number: '2026-0455', customer: 'Familie Wagner', project: 'Einfamilienhaus', amount: 9250, due: dateOffset(14), status: 'Versendet' },
    ],
    appointments: [
      { id: 'demo-appointment-1', date: dateOffset(0), time: '14:30', title: 'Baubesprechung', project: 'Neubau Wohnanlage', people: '6 Teilnehmer', status: 'Geplant', day: (new Date().getDay() + 6) % 7, hour: 14, tone: 'purple' },
      { id: 'demo-appointment-2', date: dateOffset(1), time: '09:00', title: 'Lieferung Beton', project: 'Bürogebäude West', people: 'Ali Demir', status: 'Bestätigt', day: new Date().getDay() % 7, hour: 9, tone: 'green' },
      { id: 'demo-appointment-3', date: dateOffset(1), time: '15:00', title: 'Kundentermin Müller', project: 'Einfamilienhaus', people: 'Max Schmidt', status: 'Geplant', day: new Date().getDay() % 7, hour: 15, tone: 'blue' },
      { id: 'demo-appointment-4', date: dateOffset(3), time: '11:00', title: 'Abnahme Elektroinstallation', project: 'Sanierung Altbau', people: '3 Teilnehmer', status: 'Geplant', day: (new Date().getDay() + 2) % 7, hour: 11, tone: 'blue' },
    ],
    tasks: [
      { id: 'demo-task-site', date: dateOffset(0), time: '08:00', title: 'Baustelle München', project: 'Neubau Wohnanlage', note: 'Rohbau überprüfen', status: 'Erledigt', priority: 'Mittel' },
      { id: 'demo-task-offer', date: dateOffset(0), time: '10:30', title: 'Angebot Müller', project: 'Sanierung Altbau', note: 'Angebot fertigstellen', status: 'Erledigt', priority: 'Hoch' },
      { id: 'demo-task-material', date: dateOffset(0), time: '13:00', title: 'Material bestellen', project: 'Neubau Wohnanlage', note: 'Zement und Beton', status: 'In Arbeit', priority: 'Hoch' },
      { id: 'demo-task-tool', date: dateOffset(0), time: '15:00', title: 'Werkzeugprüfung', project: 'Bürogebäude West', note: 'Sicherheitscheck für Werkzeug Nr. 17', status: 'Nicht begonnen', priority: 'Mittel' },
      { id: 'demo-task-team', date: dateOffset(0), time: '16:30', title: 'Team-Meeting', project: 'Neubau Wohnanlage', note: 'Tagesabschluss und morgiger Einsatzplan', status: 'Nicht begonnen', priority: 'Niedrig' },
    ],
    hours: [
      { id: 'demo-hours-max', employee: 'Max Müller', project: 'Neubau Wohnanlage', date: dateOffset(0), start: '07:00', end: '15:20', breakTime: '45 Min.', total: '7h 35m', activity: 'Rohbau und Baustellenkoordination', status: 'Bestätigt' },
      { id: 'demo-hours-ali', employee: 'Ali Demir', project: 'Bürogebäude West', date: dateOffset(0), start: '07:15', end: '15:05', breakTime: '30 Min.', total: '7h 20m', activity: 'Elektroinstallation im zweiten Obergeschoss', status: 'Geprüft' },
      { id: 'demo-hours-tim', employee: 'Tim Schneider', project: 'Sanierung Altbau', date: dateOffset(-1), start: '08:00', end: '16:30', breakTime: '30 Min.', total: '8h 00m', activity: 'Mauerarbeiten im Innenhof', status: 'Offen' },
    ],
    offers: [
      { id: 'demo-offer-1', number: 'ANG-2026-031', customer: 'Familie Schneider', project: 'Sanierung Altbau', amount: 28500, status: 'Prüfung erforderlich', updated: 'Heute, 09:20' },
      { id: 'demo-offer-2', number: 'ANG-2026-030', customer: 'Wohnbau GmbH', project: 'Neubau Wohnanlage', amount: 84200, status: 'Versendet', updated: 'Gestern' },
      { id: 'demo-offer-3', number: 'ANG-2026-029', customer: 'Familie Wagner', project: 'Einfamilienhaus', amount: 12600, status: 'Angenommen', updated: dateOffset(-3) },
    ],
    tools: [
      { id: 'demo-tool-17', name: 'Bohrhammer Hilti TE 70', number: 'Nr. 17', category: 'Baumaschinen', location: 'Neubau Wohnanlage', purchaseDate: '12.03.2023', purchasePrice: 1250, lastMaintenance: '10.03.2026', nextCheck: 'Überfällig', status: 'Prüfung fällig', icon: '🔩' },
      { id: 'demo-tool-18', name: 'Laser-Nivelliergerät', number: 'Nr. 18', category: 'Elektrowerkzeuge', location: 'Hauptlager', purchaseDate: '20.06.2024', purchasePrice: 320, lastMaintenance: '05.05.2026', nextCheck: dateOffset(12), status: 'Einsatzbereit', icon: '🔧' },
      { id: 'demo-tool-22', name: 'Betonmischer 160L', number: 'Nr. 22', category: 'Baumaschinen', location: 'Bürogebäude West', purchaseDate: '10.09.2023', purchasePrice: 2850, lastMaintenance: '02.05.2026', nextCheck: dateOffset(18), status: 'Einsatzbereit', icon: '⚙' },
      { id: 'demo-tool-31', name: 'Akku-Schlagschrauber', number: 'Nr. 31', category: 'Elektrowerkzeuge', location: 'Fahrzeug M-BC 204', purchaseDate: '22.05.2025', purchasePrice: 280, lastMaintenance: '20.04.2026', nextCheck: dateOffset(24), status: 'Einsatzbereit', icon: '🔧' },
    ],
    calls: [
      { id: 'demo-call-schneider', contact: 'Familie Schneider', person: 'Anna Schmidt', time: 'Heute, 09:32', subject: 'Rückfrage zum Angebot', status: 'Rückruf vereinbart', related: 'Sanierung Altbau' },
      { id: 'demo-call-wagner', contact: 'Familie Wagner', person: 'Max Schmidt', time: 'Gestern, 16:10', subject: 'Terminbestätigung', status: 'Erledigt', related: 'Einfamilienhaus' },
    ],
    messages: [
      { id: 'demo-message-site', from: 'Baustelle München', person: 'Max Müller', time: 'Heute, 08:48', text: 'Die Deckenarbeiten im zweiten Obergeschoss sind abgeschlossen.', status: 'Ungelesen', related: 'Neubau Wohnanlage' },
      { id: 'demo-message-supplier', from: 'Betonwerk Süd', person: 'Disposition', time: 'Heute, 08:15', text: 'Die Lieferung Beton B25 ist für morgen um 09:00 bestätigt.', status: 'Ungelesen', related: 'Bürogebäude West' },
    ],
    updates: [
      { id: 'demo-update-housing', project: 'Neubau Wohnanlage', place: 'München', time: 'Heute, 08:50', title: 'Deckenarbeiten abgeschlossen', detail: 'Zweites Obergeschoss bereit für die Elektroinstallation.', progress: 72, status: 'Planmäßig' },
      { id: 'demo-update-west', project: 'Bürogebäude West', place: 'Hamburg', time: 'Heute, 08:10', title: 'Betonlieferung bestätigt', detail: 'Anlieferung für morgen um 09:00 eingeplant.', progress: 58, status: 'Planmäßig' },
      { id: 'demo-update-altbau', project: 'Sanierung Altbau', place: 'Berlin', time: 'Gestern, 16:40', title: 'Zeitplan prüfen', detail: 'Innenausbau liegt einen Tag hinter dem Plan.', progress: 44, status: 'Verzögert' },
    ],
    activityLog: [
      { id: 'demo-activity-invoice', title: 'Rechnung 2026-0458 erstellt', detail: 'Wohnbau GmbH · 18.450 €', date: dateOffset(0), time: '09:45', icon: '▤', tone: 'blue', status: 'Erledigt' },
      { id: 'demo-activity-material', title: 'Materialbestand überprüft', detail: 'Zement CEM II · Hauptlager', date: dateOffset(0), time: '09:18', icon: '⬡', tone: 'green', status: 'Aktualisiert' },
      { id: 'demo-activity-team', title: 'Mitarbeiter informiert', detail: 'Max Müller · Einsatzplan', date: dateOffset(0), time: '08:56', icon: '♧', tone: 'purple', status: 'Erledigt' },
    ],
    calculations: [],
    employeeAssignments: [],
    projectPhotos: [],
    jarvisActivities: [],
    jarvisActivityStates: {},
    dayPlanStates: {},
  })
})()
