import { useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import './App.css'

type Project = { id: number; name: string; client: string; address: string; progress: number; budget: number; status: string; color: string }
type Task = { id: number; title: string; project: string; due: string; priority: string; done: boolean }
type Entry = { id: number; title: string; project: string; date: string; text: string; weather: string }
type EstimateItem = { id: number; name: string; quantity: number; unit: string; price: number }
type AppData = { projects: Project[]; tasks: Task[]; entries: Entry[]; estimates: EstimateItem[] }

const initialData: AppData = {
  projects: [
    { id: 1, name: 'Küchenumbau Familie Weber', client: 'Markus Weber', address: 'Lindenstraße 18, München', progress: 68, budget: 24800, status: 'In Arbeit', color: 'blue' },
    { id: 2, name: 'Badsanierung · Altbau', client: 'Sophie Keller', address: 'Am Stadtpark 4, München', progress: 35, budget: 16200, status: 'In Arbeit', color: 'orange' },
    { id: 3, name: 'Dachausbau Schneider', client: 'Thomas Schneider', address: 'Waldweg 27, Dachau', progress: 12, budget: 39200, status: 'Geplant', color: 'green' },
  ],
  tasks: [
    { id: 1, title: 'Elektroinstallation abnehmen', project: 'Küchenumbau Familie Weber', due: 'Heute', priority: 'Hoch', done: false },
    { id: 2, title: 'Fliesenmuster mit Kundin abstimmen', project: 'Badsanierung · Altbau', due: 'Heute', priority: 'Mittel', done: false },
    { id: 3, title: 'Material für Dachfenster bestellen', project: 'Dachausbau Schneider', due: 'Morgen', priority: 'Mittel', done: false },
    { id: 4, title: 'Untergrund Küche vorbereiten', project: 'Küchenumbau Familie Weber', due: 'Gestern', priority: 'Niedrig', done: true },
  ],
  entries: [
    { id: 1, title: 'Elektroarbeiten abgeschlossen', project: 'Küchenumbau Familie Weber', date: 'Heute, 11:42', text: 'Neue Leitungen in der Küchenzeile verlegt. Steckdosen und Anschlüsse geprüft. Morgen kann die Trockenbauwand geschlossen werden.', weather: '☀️ 18°' },
    { id: 2, title: 'Wasseranschluss geprüft', project: 'Badsanierung · Altbau', date: 'Gestern, 16:15', text: 'Dichtheitsprüfung erfolgreich. Material für die bodengleiche Dusche ist vollständig geliefert.', weather: '⛅ 16°' },
  ],
  estimates: [
    { id: 1, name: 'Montage Arbeitsplatte', quantity: 6, unit: 'm', price: 48 },
    { id: 2, name: 'Elektroinstallation', quantity: 1, unit: 'Pauschal', price: 680 },
    { id: 3, name: 'Wandfliesen verlegen', quantity: 14, unit: 'm²', price: 72 },
  ],
}

function readData(): AppData {
  try {
    const saved = localStorage.getItem('build-control-ai-data')
    return saved ? { ...initialData, ...JSON.parse(saved) } : initialData
  } catch {
    return initialData
  }
}

const navItems = [
  { id: 'dashboard', label: 'Übersicht', icon: 'grid' },
  { id: 'projects', label: 'Projekte', icon: 'briefcase' },
  { id: 'tasks', label: 'Aufgaben', icon: 'check' },
  { id: 'estimate', label: 'Kalkulation', icon: 'calculator' },
  { id: 'diary', label: 'Bautagebuch', icon: 'book' },
  { id: 'ai', label: 'KI-Bauassistent', icon: 'spark' },
]

function Icon({ name, size = 18 }: { name: string; size?: number }) {
  const paths: Record<string, ReactNode> = {
    grid: <><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /></>,
    briefcase: <><rect x="3" y="7" width="18" height="14" rx="2" /><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M3 12h18M10 12v2h4v-2" /></>,
    check: <><rect x="4" y="4" width="16" height="17" rx="2" /><path d="M8 3v3m8-3v3M4 9h16m-11 5 2 2 4-4" /></>,
    calculator: <><rect x="4" y="2" width="16" height="20" rx="2" /><path d="M8 6h8v4H8zm0 8h.01M12 14h.01M16 14h.01M8 18h.01M12 18h.01M16 18h.01" /></>,
    book: <><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v17H6.5A2.5 2.5 0 0 1 4 17.5z" /><path d="M4 16.5A2.5 2.5 0 0 1 6.5 14H20M8 7h8m-8 3h6" /></>,
    spark: <><path d="m12 3 1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3Z" /><path d="m19 16 .8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8L19 16ZM5 2l.6 1.4L7 4l-1.4.6L5 6l-.6-1.4L3 4l1.4-.6L5 2Z" /></>,
    plus: <path d="M12 5v14m-7-7h14" />,
    arrow: <path d="M5 12h14m-7-7 7 7-7 7" />,
    pin: <><path d="M20 10c0 5-8 12-8 12S4 15 4 10a8 8 0 1 1 16 0Z" /><circle cx="12" cy="10" r="2.5" /></>,
    calendar: <><rect x="3" y="5" width="18" height="16" rx="2" /><path d="M16 3v4M8 3v4M3 10h18" /></>,
    clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
    upload: <><path d="M12 16V4m-5 5 5-5 5 5" /><path d="M4 16v4h16v-4" /></>,
    close: <path d="m18 6-12 12M6 6l12 12" />,
    camera: <><path d="M14 4h-4L8 7H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-4z" /><circle cx="12" cy="13" r="3" /></>,
    trash: <><path d="M3 6h18m-2 0-1 14H6L5 6m4 0V4h6v2m-5 4v6m4-6v6" /></>,
  }
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name] ?? paths.grid}</svg>
}

function money(value: number) {
  return new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 }).format(value)
}

function App() {
  const [data, setData] = useState<AppData>(readData)
  const [page, setPage] = useState('dashboard')
  const [modal, setModal] = useState('')
  const [notice, setNotice] = useState('')
  const [selectedProject, setSelectedProject] = useState('')
  const [photo, setPhoto] = useState('')
  const [analysis, setAnalysis] = useState('')
  const fileInput = useRef<HTMLInputElement>(null)

  const updateData = (next: AppData) => {
    setData(next)
    localStorage.setItem('build-control-ai-data', JSON.stringify(next))
  }
  const notify = (text: string) => {
    setNotice(text)
    window.setTimeout(() => setNotice(''), 2800)
  }
  const tasksOpen = data.tasks.filter((task) => !task.done).length
  const totalBudget = data.projects.reduce((sum, project) => sum + project.budget, 0)
  const estimateSubtotal = useMemo(() => data.estimates.reduce((sum, item) => sum + item.quantity * item.price, 0), [data.estimates])

  const showNewProject = () => setModal('project')
  const addProject = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const project: Project = {
      id: Date.now(), name: String(form.get('name')), client: String(form.get('client')), address: String(form.get('address')),
      progress: 0, budget: Number(form.get('budget')) || 0, status: 'Geplant', color: ['blue', 'orange', 'green'][data.projects.length % 3],
    }
    updateData({ ...data, projects: [project, ...data.projects] })
    setModal('')
    notify('Projekt wurde angelegt.')
  }
  const addTask = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const task: Task = { id: Date.now(), title: String(form.get('title')), project: String(form.get('project')), due: String(form.get('due')), priority: String(form.get('priority')), done: false }
    updateData({ ...data, tasks: [task, ...data.tasks] })
    setModal('')
    notify('Aufgabe hinzugefügt.')
  }
  const addEntry = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const entry: Entry = { id: Date.now(), title: String(form.get('title')), project: String(form.get('project')), date: `Heute, ${new Date().toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })}`, text: String(form.get('text')), weather: '☀️ 18°' }
    updateData({ ...data, entries: [entry, ...data.entries] })
    setModal('')
    notify('Tagebucheintrag gespeichert.')
  }

  const completeTask = (id: number) => updateData({ ...data, tasks: data.tasks.map((task) => task.id === id ? { ...task, done: !task.done } : task) })
  const addEstimateItem = () => updateData({ ...data, estimates: [...data.estimates, { id: Date.now(), name: 'Neue Position', quantity: 1, unit: 'Stk.', price: 0 }] })
  const updateEstimate = (id: number, key: 'name' | 'quantity' | 'price', value: string) => updateData({
    ...data, estimates: data.estimates.map((item) => item.id === id
      ? { ...item, [key]: key === 'quantity' || key === 'price' ? Number(value) || 0 : value }
      : item),
  })
  const analyzePhoto = () => {
    if (!photo) {
      fileInput.current?.click()
      return
    }
    setAnalysis('Die Bilddatei wurde geladen. Für eine echte KI-Auswertung müssen noch ein KI-Anbieter und ein sicherer API-Endpunkt verbunden werden. Ergänze deine Beobachtungen unten und nutze die Hinweise als unverbindliche Checkliste.')
  }
  const handlePhoto = (file?: File) => {
    if (!file) return
    if (!file.type.startsWith('image/')) {
      notify('Bitte wähle eine Bilddatei aus.')
      return
    }
    if (file.size > 10 * 1024 * 1024) {
      notify('Das Foto darf höchstens 10 MB groß sein.')
      return
    }
    const reader = new FileReader()
    reader.onload = () => { setPhoto(String(reader.result)); setAnalysis('') }
    reader.onerror = () => notify('Das Bild konnte nicht geladen werden.')
    reader.readAsDataURL(file)
  }

  const heading = navItems.find((item) => item.id === page)?.label ?? 'Übersicht'
  const subtitle: Record<string, string> = {
    dashboard: 'Schön, dass du da bist. Hier ist dein Baustellen-Überblick.',
    projects: 'Alle Baustellen und Aufträge an einem Ort.',
    tasks: 'Was heute und in den nächsten Tagen ansteht.',
    estimate: 'Material, Leistungen und Kosten im Blick.',
    diary: 'Fortschritt und wichtige Ereignisse dokumentieren.',
    ai: 'Fotos und Fragen rund um deine Baustelle.',
  }

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <a className="brand" href="#" onClick={(event) => { event.preventDefault(); setPage('dashboard') }}>
          <span className="brand-mark"><span /></span>
          <span className="brand-name">buildcontrol<span>AI</span><small>HANDWERK. EINFACH. IM GRIFF.</small></span>
        </a>
        <div className="workspace-label">ARBEITSBEREICH</div>
        <nav className="main-nav" aria-label="Hauptnavigation">
          {navItems.map((item) => (
            <button key={item.id} className={`nav-item ${page === item.id ? 'active' : ''}`} aria-label={item.label} onClick={() => setPage(item.id)}>
              <Icon name={item.icon} /><span>{item.label}</span>
              {item.id === 'tasks' && tasksOpen > 0 && <span className="nav-count">{tasksOpen}</span>}
              {item.id === 'ai' && <span className="new-dot" />}
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <div className="weather-card"><div className="weather-icon">☀️</div><div><strong>München</strong><span>18° · Sonnig</span></div><span className="weather-date">MO, 23. NOV</span></div>
          <div className="profile"><div className="avatar">MK</div><div className="profile-copy"><strong>Max König</strong><span>Handwerksbetrieb</span></div><button className="more-button" aria-label="Weitere Optionen">···</button></div>
        </div>
      </aside>

      <main className="main-area">
        <header className="topbar">
          <div className="breadcrumbs"><span>Arbeitsbereich</span><span className="crumb-slash">/</span><strong>{heading}</strong></div>
          <div className="top-actions"><span className="sync-label"><i /> Alles gespeichert</span><button className="top-avatar" title="Profil">MK</button></div>
        </header>
        <div className="page-content">
          <div className="page-heading">
            <div><div className="eyebrow">MONTAG, 23. NOVEMBER 2026</div><h1>{page === 'dashboard' ? 'Guten Morgen, Max' : heading}<span className="heading-period">{page === 'dashboard' ? '.' : ''}</span></h1><p>{subtitle[page]}</p></div>
            <div className="heading-actions">
              {page === 'dashboard' && <button className="button button-outline" onClick={() => { setPage('diary'); setModal('entry') }}><Icon name="book" size={16} /> Eintrag erstellen</button>}
              <button className="button button-primary" onClick={page === 'tasks' ? () => setModal('task') : showNewProject}><Icon name="plus" size={17} />{page === 'tasks' ? 'Aufgabe hinzufügen' : 'Neues Projekt'}</button>
            </div>
          </div>

          {page === 'dashboard' && <>
            <section className="stats-grid">
              <article className="stat-card"><div className="stat-top"><span>Aktive Projekte</span><span className="stat-icon icon-blue"><Icon name="briefcase" size={17} /></span></div><div className="stat-value">{data.projects.length}<span className="stat-unit">Projekte</span></div><div className="stat-foot"><span className="status-dot green-dot" />{data.projects.filter((project) => project.status === 'In Arbeit').length} Baustellen laufen gerade</div></article>
              <article className="stat-card"><div className="stat-top"><span>Offene Aufgaben</span><span className="stat-icon icon-yellow"><Icon name="check" size={17} /></span></div><div className="stat-value">{tasksOpen}<span className="stat-unit">Aufgaben</span></div><div className="stat-foot"><span className="urgent-text">{data.tasks.filter((task) => !task.done && task.due === 'Heute').length} heute fällig</span><span> · im Blick behalten</span></div></article>
              <article className="stat-card"><div className="stat-top"><span>Projektvolumen</span><span className="stat-icon icon-green">€</span></div><div className="stat-value">{money(totalBudget)}</div><div className="stat-foot"><span>Gesamtbudget deiner Projekte</span></div></article>
              <article className="stat-card"><div className="stat-top"><span>Nächster Termin</span><span className="stat-icon icon-purple"><Icon name="calendar" size={17} /></span></div><div className="stat-value stat-date">Heute, 14:30</div><div className="stat-foot"><span>Abnahme · Küche Weber</span></div></article>
            </section>

            <section className="content-grid">
              <div className="panel projects-panel">
                <div className="panel-heading"><div><h2>Deine Projekte</h2><p>Behalte den Baufortschritt im Blick</p></div><button className="text-button" onClick={() => setPage('projects')}>Alle Projekte <Icon name="arrow" size={15} /></button></div>
                <div className="project-list">
                  {data.projects.slice(0, 3).map((project) => <ProjectRow key={project.id} project={project} onClick={() => { setSelectedProject(project.name); setPage('projects') }} />)}
                  {data.projects.length === 0 && <EmptyState text="Noch keine Projekte angelegt." action="Erstes Projekt erstellen" onClick={showNewProject} />}
                </div>
                <button className="add-project-row" onClick={showNewProject}><span className="plus-circle"><Icon name="plus" size={15} /></span>Projekt hinzufügen</button>
              </div>
              <div className="right-column">
                <div className="panel tasks-panel">
                  <div className="panel-heading"><div><h2>Aufgaben im Fokus</h2><p>Das steht als Nächstes an</p></div><button className="icon-button" aria-label="Alle Aufgaben" onClick={() => setPage('tasks')}><Icon name="arrow" size={17} /></button></div>
                  <div className="task-list">
                    {data.tasks.filter((task) => !task.done).slice(0, 3).map((task) => <TaskRow key={task.id} task={task} onToggle={() => completeTask(task.id)} />)}
                    {tasksOpen === 0 && <EmptyState text="Alles erledigt. Gute Arbeit!" />}
                  </div>
                  <button className="all-tasks-link" onClick={() => setPage('tasks')}>Alle Aufgaben ansehen <Icon name="arrow" size={14} /></button>
                </div>
                <div className="assistant-card"><div className="assistant-top"><span className="assistant-icon"><Icon name="spark" size={19} /></span><span className="assistant-badge">BETA</span></div><h3>Dein Bauassistent</h3><p>Fragen, Fotos und schnelle Hilfe für deinen Baustellenalltag.</p><button onClick={() => setPage('ai')}>Assistent öffnen <Icon name="arrow" size={15} /></button><div className="assistant-decoration">✳</div></div>
              </div>
            </section>
            <section className="panel diary-preview">
              <div className="panel-heading"><div><h2>Aus dem Bautagebuch</h2><p>Die letzten Aktivitäten auf deinen Baustellen</p></div><button className="text-button" onClick={() => setPage('diary')}>Zum Bautagebuch <Icon name="arrow" size={15} /></button></div>
              <DiaryEntries entries={data.entries.slice(0, 2)} />
            </section>
          </>}

          {page === 'projects' && <section className="panel page-panel"><div className="panel-heading"><div><h2>{selectedProject || 'Alle Projekte'}</h2><p>{data.projects.length} Projekte · Fortschritt und Budget</p></div><button className="button button-primary small-button" onClick={showNewProject}><Icon name="plus" size={16} /> Neues Projekt</button></div><div className="project-list full-project-list">{data.projects.map((project) => <ProjectRow key={project.id} project={project} expanded onClick={() => setSelectedProject(selectedProject === project.name ? '' : project.name)} />)}{data.projects.length === 0 && <EmptyState text="Noch keine Projekte angelegt." action="Erstes Projekt erstellen" onClick={showNewProject} />}</div></section>}

          {page === 'tasks' && <section className="panel page-panel"><div className="panel-heading"><div><h2>Aufgabenliste</h2><p>{tasksOpen} offen · {data.tasks.length - tasksOpen} erledigt</p></div><button className="button button-primary small-button" onClick={() => setModal('task')}><Icon name="plus" size={16} /> Aufgabe hinzufügen</button></div><div className="task-list all-task-list">{data.tasks.map((task) => <TaskRow key={task.id} task={task} onToggle={() => completeTask(task.id)} expanded />)}</div></section>}

          {page === 'estimate' && <section className="panel page-panel estimate-panel"><div className="panel-heading"><div><h2>Kostenschätzung</h2><p>Positionen bearbeiten und Gesamtkosten live berechnen</p></div><button className="button button-outline small-button" onClick={() => window.print()}>Drucken / PDF</button></div><label className="estimate-project-label">Projekt<select value={selectedProject || data.projects[0]?.name || ''} onChange={(event) => setSelectedProject(event.target.value)}>{data.projects.map((project) => <option key={project.id}>{project.name}</option>)}</select></label><div className="estimate-table"><div className="estimate-header"><span>LEISTUNG / MATERIAL</span><span>MENGE</span><span>EINHEIT</span><span>PREIS / EINH.</span><span>GESAMT</span><span /></div>{data.estimates.map((item) => <div className="estimate-row" key={item.id}><input aria-label="Leistung" value={item.name} onChange={(event) => updateEstimate(item.id, 'name', event.target.value)} /><input aria-label="Menge" type="number" min="0" value={item.quantity} onChange={(event) => updateEstimate(item.id, 'quantity', event.target.value)} /><span className="estimate-unit">{item.unit}</span><div className="price-input"><span>€</span><input aria-label="Preis pro Einheit" type="number" min="0" value={item.price} onChange={(event) => updateEstimate(item.id, 'price', event.target.value)} /></div><strong>{money(item.quantity * item.price)}</strong><button className="icon-button danger-button" aria-label="Position löschen" onClick={() => updateData({ ...data, estimates: data.estimates.filter((row) => row.id !== item.id) })}><Icon name="trash" size={15} /></button></div>)}</div><button className="add-estimate" onClick={addEstimateItem}><Icon name="plus" size={15} /> Position hinzufügen</button><div className="estimate-totals"><div><span>Nettosumme</span><strong>{money(estimateSubtotal)}</strong></div><div><span>MwSt. 19 %</span><strong>{money(estimateSubtotal * 0.19)}</strong></div><div className="estimate-grand"><span>Gesamtsumme inkl. MwSt.</span><strong>{money(estimateSubtotal * 1.19)}</strong></div></div><p className="estimate-disclaimer">Unverbindliche Kalkulation. Preise und Steuersatz bitte vor Angebotsabgabe prüfen.</p></section>}

          {page === 'diary' && <section className="panel page-panel"><div className="panel-heading"><div><h2>Baustellen-Tagebuch</h2><p>Dokumentation und Verlauf deiner Projekte</p></div><button className="button button-primary small-button" onClick={() => setModal('entry')}><Icon name="plus" size={16} /> Eintrag erstellen</button></div><DiaryEntries entries={data.entries} /><div className="diary-action"><button className="button button-outline" onClick={() => setModal('entry')}><Icon name="plus" size={16} /> Neuen Eintrag verfassen</button></div></section>}

          {page === 'ai' && <section className="ai-layout"><div className="panel ai-main"><div className="ai-intro-icon"><Icon name="spark" size={23} /></div><div className="eyebrow">DEIN DIGITALER HELFER</div><h2>Was gibt's auf der Baustelle?</h2><p className="ai-description">Lade ein Foto hoch oder beschreibe, wobei du Hilfe brauchst. Die KI-Analyse ist vorbereitet, benötigt aber eine Verbindung zu einem KI-Dienst.</p><input ref={fileInput} className="visually-hidden" type="file" accept="image/*" capture="environment" onChange={(event) => handlePhoto(event.target.files?.[0])} /><button className={`upload-zone ${photo ? 'has-photo' : ''}`} onClick={() => fileInput.current?.click()} onDragOver={(event) => event.preventDefault()} onDrop={(event) => { event.preventDefault(); handlePhoto(event.dataTransfer.files[0]) }}>{photo ? <><img src={photo} alt="Hochgeladenes Baustellenfoto" /><span className="photo-change"><Icon name="camera" size={15} /> Foto ändern</span></> : <><span className="upload-icon"><Icon name="upload" size={20} /></span><strong>Baustellenfoto hochladen</strong><span>Foto hier ablegen oder zum Auswählen klicken</span><small>JPG, PNG oder HEIC · bis zu 10 MB</small></>}</button><label className="field-label">Deine Frage oder Beobachtung<textarea rows={4} placeholder="z. B. Ist dieser Riss im Putz bedenklich? Oder beschreibe, wobei du Unterstützung brauchst." /></label><div className="ai-actions"><span>Bitte keine personenbezogenen Daten hochladen.</span><button className="button button-primary" onClick={analyzePhoto}><Icon name="spark" size={16} /> Analyse starten</button></div>{analysis && <div className="analysis-result"><div className="result-label"><span className="status-dot amber-dot" /> VORBEREITETE DEMO-ANTWORT</div><p>{analysis}</p><p><strong>Hinweis:</strong> Eine automatisierte Auswertung ist noch nicht aktiv. Bei statischen, elektrischen oder sicherheitsrelevanten Problemen bitte eine Fachperson hinzuziehen.</p></div>}</div><aside className="panel ai-tips"><h3>Wobei ich helfen kann</h3><div className="tip-item"><span className="tip-icon">📷</span><div><strong>Fotos einschätzen</strong><p>Schäden, Materialien oder Arbeitsschritte beschreiben lassen.</p></div></div><div className="tip-item"><span className="tip-icon">🧰</span><div><strong>Fachfragen klären</strong><p>Fragen zu Werkzeugen, Abläufen und Materialien stellen.</p></div></div><div className="tip-item"><span className="tip-icon">📝</span><div><strong>Texte vorbereiten</strong><p>Notizen für Kunden, Angebote oder Bautagebuch formulieren.</p></div></div><div className="ai-privacy">Antworten sind unverbindliche Hinweise und ersetzen keine fachliche Prüfung vor Ort.</div></aside></section>}

          <footer className="page-footer"><span>Build Control AI <span className="footer-dot">·</span> Dein Betrieb. Dein Überblick.</span><span>Deine Daten werden lokal in diesem Browser gespeichert.</span></footer>
        </div>
      </main>

      {modal && <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setModal('') }}><div className="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><div className="modal-heading"><div><span className="eyebrow">BUILD CONTROL AI</span><h2 id="modal-title">{modal === 'project' ? 'Neues Projekt' : modal === 'task' ? 'Aufgabe hinzufügen' : 'Bautagebuch-Eintrag'}</h2></div><button className="icon-button" onClick={() => setModal('')} aria-label="Schließen"><Icon name="close" /></button></div>{modal === 'project' && <form onSubmit={addProject}><label>Projektname<input name="name" required placeholder="z. B. Badsanierung Familie Müller" /></label><label>Kunde / Ansprechpartner<input name="client" required placeholder="Vor- und Nachname" /></label><label>Baustellenadresse<input name="address" placeholder="Straße, PLZ, Ort" /></label><label>Geplantes Budget (€)<input name="budget" type="number" min="0" placeholder="0" /></label><div className="modal-actions"><button type="button" className="button button-outline" onClick={() => setModal('')}>Abbrechen</button><button type="submit" className="button button-primary">Projekt anlegen</button></div></form>}{modal === 'task' && <form onSubmit={addTask}><label>Aufgabe<input name="title" required placeholder="Was muss erledigt werden?" /></label><label>Projekt<select name="project" required>{data.projects.map((project) => <option key={project.id}>{project.name}</option>)}</select></label><label>Fällig<select name="due"><option>Heute</option><option>Morgen</option><option>Diese Woche</option><option>Nächste Woche</option></select></label>      <label>Priorität<select name="priority" defaultValue="Mittel"><option>Hoch</option><option>Mittel</option><option>Niedrig</option></select></label><div className="modal-actions"><button type="button" className="button button-outline" onClick={() => setModal('')}>Abbrechen</button><button type="submit" className="button button-primary">Aufgabe speichern</button></div></form>}{modal === 'entry' && <form onSubmit={addEntry}><label>Projekt<select name="project" required>{data.projects.map((project) => <option key={project.id}>{project.name}</option>)}</select></label><label>Überschrift<input name="title" required placeholder="Was ist heute passiert?" /></label><label>Beobachtungen<textarea name="text" required rows={5} placeholder="Arbeitsschritte, Lieferung, Absprachen oder besondere Vorkommnisse …" /></label><div className="modal-actions"><button type="button" className="button button-outline" onClick={() => setModal('')}>Abbrechen</button><button type="submit" className="button button-primary">Eintrag speichern</button></div></form>}</div></div>}
      {notice && <div className="toast"><span className="toast-check">✓</span>{notice}</div>}
    </div>
  )
}

function ProjectRow({ project, onClick, expanded = false }: { project: Project; onClick: () => void; expanded?: boolean }) {
  const initials = (project.name.match(/[A-Za-zÄÖÜäöüß0-9]+/g) ?? []).slice(0, 2).map((word) => word[0]).join('')
  return <button className={`project-row ${expanded ? 'project-row-expanded' : ''}`} onClick={onClick}><span className={`project-avatar ${project.color}`}>{initials}</span><span className="project-main"><span className="project-name">{project.name}</span><span className="project-meta"><Icon name="pin" size={13} />{project.address || project.client}</span><span className="progress-wrap"><span className="progress-track"><span className={`progress-fill ${project.color}`} style={{ width: `${project.progress}%` }} /></span><span className="progress-percent">{project.progress}%</span></span></span><span className="project-side"><span className={`project-status ${project.status === 'In Arbeit' ? 'in-progress' : 'planned'}`}><i />{project.status}</span><strong>{money(project.budget)}</strong><small>Projektbudget</small></span><span className="row-chevron"><Icon name="arrow" size={16} /></span></button>
}

function TaskRow({ task, onToggle, expanded = false }: { task: Task; onToggle: () => void; expanded?: boolean }) {
  return <div className={`task-row ${task.done ? 'task-done' : ''} ${expanded ? 'task-row-expanded' : ''}`}><button className={`task-check ${task.done ? 'checked' : ''}`} aria-label={task.done ? 'Als offen markieren' : 'Als erledigt markieren'} onClick={onToggle}>{task.done && '✓'}</button><button className="task-content" onClick={onToggle}><span className="task-title">{task.title}</span><span className="task-project">{task.project}</span></button><span className={`task-due ${task.due === 'Heute' && !task.done ? 'due-today' : ''}`}><Icon name="calendar" size={13} />{task.due}</span><span className={`priority priority-${task.priority.toLowerCase()}`}>{task.priority}</span></div>
}

function DiaryEntries({ entries }: { entries: Entry[] }) {
  if (!entries.length) return <div className="empty-diary">Noch keine Einträge vorhanden. Halte den Fortschritt direkt fest.</div>
  return <div className="diary-list">{entries.map((entry) => <article className="diary-entry" key={entry.id}><span className="diary-timeline"><i /></span><div className="diary-copy"><div className="diary-entry-heading"><h3>{entry.title}</h3><span>{entry.date}</span></div><div className="diary-project"><Icon name="briefcase" size={13} />{entry.project}<span className="weather">{entry.weather}</span></div><p>{entry.text}</p></div></article>)}</div>
}

function EmptyState({ text, action, onClick }: { text: string; action?: string; onClick?: () => void }) {
  return <div className="empty-state"><p>{text}</p>{action && onClick && <button className="text-button" onClick={onClick}>{action} <Icon name="arrow" size={14} /></button>}</div>
}

export default App
