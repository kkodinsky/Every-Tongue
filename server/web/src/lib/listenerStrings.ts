/// The listener page in the congregant's own language.
///
/// A page that asks someone to pick Estonian and then keeps talking to them in
/// English is only half-translated: the person who most needs this product is
/// the person who cannot read the interface around it. So the whole surface —
/// labels, buttons, status words, the notes under them — follows the language
/// the listener chose, and the language names in the picker are written the way
/// their own speakers write them ("Eesti keel", never "Estonian").
///
/// English is the base and every other language a partial override, so a
/// missing string degrades to English rather than to a blank. New UI copy is
/// therefore added in English first and translated afterwards without anything
/// breaking in between.
///
/// Nothing on the page is exempt. The one deliberate English island — the
/// volunteers' lock-screen diagnostics rig — was removed on 2026-08-30, so
/// every string a congregant can see is in here.

export interface ListenerStrings {
  greeting: string;
  roomCodeLabel: string;
  languageLabel: string;
  joinButton: string;
  joinNote: string;
  statusLabel: string;
  statusNotJoined: string;
  statusConnecting: string;
  statusFailed: string;
  statusLeft: string;
  statusBadCode: string;
  statusNotStarted: string;
  statusStarting: string;
  statusNoLanguage: string;
  statusRoomFull: string;
  langNoteEnterCode: string;
  langNoteOne: (name: string) => string;
  langNoteMany: (count: number) => string;
  langNoteUnreadable: string;
  langNoteNotOpen: string;
  langNoteOnDemand: string;
  youListen: string;
  soundTurnOn: string;
  soundTurnOff: string;
  noteSoundOn: string;
  noteSoundOff: string;
  leave: string;
  tallyConnected: string;
  tallyNoAudio: string;
  tallyReconnecting: string;
  tallyLost: string;
  capConnecting: string;
  capWaiting: string;
  capNone: string;
}

/// How each language writes its own name. Separate from the string tables
/// because the picker must be able to name a language this file has no UI
/// translation for — a congregant recognizes "Latviešu" whether or not the
/// buttons around it have been translated yet.
const NATIVE_NAMES: Record<string, string> = {
  en: "English",
  et: "Eesti keel",
  ru: "Русский",
  uk: "Українська",
  lv: "Latviešu",
  lt: "Lietuvių",
  fi: "Suomi",
  sv: "Svenska",
  no: "Norsk",
  nb: "Norsk",
  da: "Dansk",
  de: "Deutsch",
  es: "Español",
  pt: "Português",
  fr: "Français",
  it: "Italiano",
  zh: "中文",
  ja: "日本語",
  ko: "한국어",
  hi: "हिन्दी",
  id: "Bahasa Indonesia",
  vi: "Tiếng Việt",
};

const EN: ListenerStrings = {
  greeting: "Welcome",
  roomCodeLabel: "Room code",
  languageLabel: "Language",
  joinButton: "Start listening",
  joinNote:
    "The code is on the screen at the sound desk. Put your earbuds in — you can lock your phone, the audio keeps playing.",
  statusLabel: "Status",
  statusNotJoined: "not joined",
  statusConnecting: "connecting",
  statusFailed: "failed",
  statusLeft: "left",
  statusBadCode: "that code is not valid",
  statusNotStarted: "this event hasn’t started yet",
  statusStarting: "starting your language — a few seconds",
  statusNoLanguage: "couldn’t start your language — try one of the others",
  statusRoomFull: "this room is full — please ask the organizers",
  langNoteEnterCode: "Enter the code above to see this event’s languages.",
  langNoteOne: (name) => `This event is in ${name}.`,
  langNoteMany: (count) => `This event is in ${count} languages.`,
  langNoteUnreadable: "Couldn’t read this room — showing every language.",
  langNoteNotOpen: "This event hasn’t started yet — the languages appear when it does.",
  langNoteOnDemand:
    "Nobody is speaking this yet — tap Start listening and it begins in a few seconds.",
  youListen: "You’re listening in",
  soundTurnOn: "Turn sound on",
  soundTurnOff: "Turn sound off",
  noteSoundOn: "You can lock your phone or put it in your pocket — the audio keeps playing.",
  noteSoundOff:
    "Sound is off — tap Turn sound on once your earbuds are in. The words below keep coming.",
  leave: "Leave quietly",
  tallyConnected: "Connected",
  tallyNoAudio: "No audio",
  tallyReconnecting: "Reconnecting",
  tallyLost: "Lost signal",
  capConnecting: "Connecting the words…",
  capWaiting: "Waiting for the first words…",
  capNone: "This event isn’t sending the words — audio only.",
};

const ET: Partial<ListenerStrings> = {
  greeting: "Tere tulemast",
  roomCodeLabel: "Ruumi kood",
  languageLabel: "Keel",
  joinButton: "Alusta kuulamist",
  joinNote:
    "Kood on helipuldi ekraanil. Pane kõrvaklapid kõrva — telefoni võib lukustada, heli mängib edasi.",
  statusLabel: "Olek",
  statusNotJoined: "pole ühendatud",
  statusConnecting: "ühendan",
  statusFailed: "ebaõnnestus",
  statusLeft: "lahkusid",
  statusBadCode: "see kood ei sobi",
  statusNotStarted: "teenistus pole veel alanud",
  statusStarting: "käivitan sinu keele — mõni sekund",
  statusNoLanguage: "sinu keelt ei õnnestunud käivitada — proovi mõnda teist",
  statusRoomFull: "see ruum on täis — palun pöördu korraldajate poole",
  langNoteEnterCode: "Sisesta ülal kood, et näha selle teenistuse keeli.",
  langNoteOne: (name) => `Selle teenistuse keel: ${name}.`,
  langNoteMany: (count) => `See teenistus on ${count} keeles.`,
  langNoteUnreadable: "Seda ruumi ei õnnestunud lugeda — näitame kõiki keeli.",
  langNoteNotOpen: "Teenistus pole veel alanud — keeled ilmuvad siis, kui see algab.",
  langNoteOnDemand:
    "Seda keelt veel ei räägita — vajuta „Alusta kuulamist“ ja see algab mõne sekundi pärast.",
  youListen: "Kuulamise keel",
  soundTurnOn: "Lülita heli sisse",
  soundTurnOff: "Lülita heli välja",
  noteSoundOn: "Võid telefoni lukustada või tasku panna — heli mängib edasi.",
  noteSoundOff:
    "Heli on väljas — vajuta „Lülita heli sisse“, kui kõrvaklapid on kõrvas. Sõnad allpool jooksevad edasi.",
  leave: "Lahku vaikselt",
  tallyConnected: "Ühendatud",
  tallyNoAudio: "Heli puudub",
  tallyReconnecting: "Taasühendan",
  tallyLost: "Ühendus katkes",
  capConnecting: "Ühendan sõnu…",
  capWaiting: "Ootan esimesi sõnu…",
  capNone: "See teenistus ei saada sõnu — ainult heli.",
};

const RU: Partial<ListenerStrings> = {
  greeting: "Добро пожаловать",
  roomCodeLabel: "Код комнаты",
  languageLabel: "Язык",
  joinButton: "Начать слушать",
  joinNote:
    "Код показан на экране у звукорежиссёра. Вставьте наушники — телефон можно заблокировать, звук не прервётся.",
  statusLabel: "Статус",
  statusNotJoined: "не подключено",
  statusConnecting: "подключение",
  statusFailed: "не удалось",
  statusLeft: "вы вышли",
  statusBadCode: "неверный код",
  statusNotStarted: "служение ещё не началось",
  statusStarting: "запускаем ваш язык — несколько секунд",
  statusNoLanguage: "не удалось запустить ваш язык — выберите другой",
  statusRoomFull: "комната заполнена — обратитесь к организаторам",
  langNoteEnterCode: "Введите код выше, чтобы увидеть языки этого служения.",
  langNoteOne: (name) => `Язык служения: ${name}.`,
  langNoteMany: (count) => `Служение идёт на ${count} языках.`,
  langNoteUnreadable: "Не удалось прочитать комнату — показаны все языки.",
  langNoteNotOpen: "Служение ещё не началось — языки появятся, когда оно начнётся.",
  langNoteOnDemand:
    "На этом языке ещё никто не говорит — нажмите «Начать слушать», и он запустится через несколько секунд.",
  youListen: "Вы слушаете на языке",
  soundTurnOn: "Включить звук",
  soundTurnOff: "Выключить звук",
  noteSoundOn: "Можно заблокировать телефон или убрать его в карман — звук продолжит играть.",
  noteSoundOff:
    "Звук выключен — нажмите «Включить звук», когда наушники будут в ушах. Слова ниже продолжают идти.",
  leave: "Выйти тихо",
  tallyConnected: "Подключено",
  tallyNoAudio: "Нет звука",
  tallyReconnecting: "Переподключение",
  tallyLost: "Сигнал потерян",
  capConnecting: "Подключаем слова…",
  capWaiting: "Ждём первых слов…",
  capNone: "Это служение не передаёт слова — только звук.",
};

const UK: Partial<ListenerStrings> = {
  greeting: "Ласкаво просимо",
  roomCodeLabel: "Код кімнати",
  languageLabel: "Мова",
  joinButton: "Почати слухати",
  joinNote:
    "Код показано на екрані біля звукорежисера. Вставте навушники — телефон можна заблокувати, звук не перерветься.",
  statusLabel: "Статус",
  statusNotJoined: "не підключено",
  statusConnecting: "підключення",
  statusFailed: "не вдалося",
  statusLeft: "ви вийшли",
  statusBadCode: "невірний код",
  statusNotStarted: "служіння ще не почалося",
  statusStarting: "запускаємо вашу мову — кілька секунд",
  statusNoLanguage: "не вдалося запустити вашу мову — оберіть іншу",
  statusRoomFull: "кімната заповнена — зверніться до організаторів",
  langNoteEnterCode: "Введіть код вище, щоб побачити мови цього служіння.",
  langNoteOne: (name) => `Мова служіння: ${name}.`,
  langNoteMany: (count) => `Служіння йде ${count} мовами.`,
  langNoteUnreadable: "Не вдалося прочитати кімнату — показано всі мови.",
  langNoteNotOpen: "Служіння ще не почалося — мови з’являться, коли воно почнеться.",
  langNoteOnDemand:
    "Цією мовою ще ніхто не говорить — натисніть «Почати слухати», і вона запуститься за кілька секунд.",
  youListen: "Ви слухаєте мовою",
  soundTurnOn: "Увімкнути звук",
  soundTurnOff: "Вимкнути звук",
  noteSoundOn: "Можна заблокувати телефон або покласти його в кишеню — звук продовжить грати.",
  noteSoundOff:
    "Звук вимкнено — натисніть «Увімкнути звук», коли навушники будуть у вухах. Слова нижче продовжують іти.",
  leave: "Вийти тихо",
  tallyConnected: "Підключено",
  tallyNoAudio: "Немає звуку",
  tallyReconnecting: "Перепідключення",
  tallyLost: "Сигнал втрачено",
  capConnecting: "Підключаємо слова…",
  capWaiting: "Чекаємо перших слів…",
  capNone: "Це служіння не передає слова — лише звук.",
};

const LV: Partial<ListenerStrings> = {
  greeting: "Laipni lūdzam",
  roomCodeLabel: "Telpas kods",
  languageLabel: "Valoda",
  joinButton: "Sākt klausīties",
  joinNote:
    "Kods ir redzams uz ekrāna pie skaņu pults. Ieliec austiņas — telefonu var aizslēgt, skaņa turpinās.",
  statusLabel: "Statuss",
  statusNotJoined: "nav pievienots",
  statusConnecting: "savienojas",
  statusFailed: "neizdevās",
  statusLeft: "aizgāji",
  statusBadCode: "šis kods nav derīgs",
  statusNotStarted: "dievkalpojums vēl nav sācies",
  statusStarting: "startējam tavu valodu — dažas sekundes",
  statusNoLanguage: "tavu valodu neizdevās startēt — izvēlies citu",
  statusRoomFull: "šī telpa ir pilna — lūdzu, vērsies pie organizatoriem",
  langNoteEnterCode: "Ievadi kodu augšā, lai redzētu šī dievkalpojuma valodas.",
  langNoteOne: (name) => `Dievkalpojuma valoda: ${name}.`,
  langNoteMany: (count) => `Dievkalpojums notiek ${count} valodās.`,
  langNoteUnreadable: "Neizdevās nolasīt šo telpu — rādām visas valodas.",
  langNoteNotOpen: "Dievkalpojums vēl nav sācies — valodas parādīsies, kad tas sāksies.",
  langNoteOnDemand:
    "Šajā valodā vēl neviens nerunā — nospied „Sākt klausīties“, un tā sāksies pēc dažām sekundēm.",
  youListen: "Tu klausies valodā",
  soundTurnOn: "Ieslēgt skaņu",
  soundTurnOff: "Izslēgt skaņu",
  noteSoundOn: "Telefonu var aizslēgt vai ielikt kabatā — skaņa turpinās.",
  noteSoundOff:
    "Skaņa ir izslēgta — nospied „Ieslēgt skaņu“, kad austiņas ir ausīs. Vārdi zemāk turpinās.",
  leave: "Iziet klusi",
  tallyConnected: "Savienots",
  tallyNoAudio: "Nav skaņas",
  tallyReconnecting: "Atjauno savienojumu",
  tallyLost: "Signāls zudis",
  capConnecting: "Savienojam vārdus…",
  capWaiting: "Gaidām pirmos vārdus…",
  capNone: "Šis dievkalpojums nesūta vārdus — tikai skaņu.",
};

const LT: Partial<ListenerStrings> = {
  greeting: "Sveiki atvykę",
  roomCodeLabel: "Kambario kodas",
  languageLabel: "Kalba",
  joinButton: "Pradėti klausytis",
  joinNote:
    "Kodas rodomas ekrane prie garso pulto. Įsidėk ausines — telefoną galima užrakinti, garsas nenutrūks.",
  statusLabel: "Būsena",
  statusNotJoined: "neprisijungta",
  statusConnecting: "jungiamasi",
  statusFailed: "nepavyko",
  statusLeft: "išėjai",
  statusBadCode: "šis kodas netinkamas",
  statusNotStarted: "pamaldos dar neprasidėjo",
  statusStarting: "paleidžiame tavo kalbą — kelios sekundės",
  statusNoLanguage: "tavo kalbos paleisti nepavyko — pasirink kitą",
  statusRoomFull: "šis kambarys pilnas — kreipkis į organizatorius",
  langNoteEnterCode: "Įvesk kodą viršuje, kad pamatytum šių pamaldų kalbas.",
  langNoteOne: (name) => `Pamaldų kalba: ${name}.`,
  langNoteMany: (count) => `Pamaldos vyksta ${count} kalbomis.`,
  langNoteUnreadable: "Nepavyko perskaityti kambario — rodomos visos kalbos.",
  langNoteNotOpen: "Pamaldos dar neprasidėjo — kalbos atsiras, kai jos prasidės.",
  langNoteOnDemand:
    "Šia kalba dar niekas nekalba — paspausk „Pradėti klausytis“, ir ji pasileis per kelias sekundes.",
  youListen: "Klausaisi kalba",
  soundTurnOn: "Įjungti garsą",
  soundTurnOff: "Išjungti garsą",
  noteSoundOn: "Telefoną gali užrakinti ar įsidėti į kišenę — garsas nenutrūks.",
  noteSoundOff:
    "Garsas išjungtas — paspausk „Įjungti garsą“, kai ausinės bus ausyse. Žodžiai apačioje toliau eina.",
  leave: "Išeiti tyliai",
  tallyConnected: "Prisijungta",
  tallyNoAudio: "Nėra garso",
  tallyReconnecting: "Jungiamasi iš naujo",
  tallyLost: "Signalas dingo",
  capConnecting: "Jungiame žodžius…",
  capWaiting: "Laukiame pirmų žodžių…",
  capNone: "Šios pamaldos nesiunčia žodžių — tik garsą.",
};

const FI: Partial<ListenerStrings> = {
  greeting: "Tervetuloa",
  roomCodeLabel: "Huoneen koodi",
  languageLabel: "Kieli",
  joinButton: "Aloita kuuntelu",
  joinNote:
    "Koodi näkyy äänipöydän näytöllä. Laita kuulokkeet korviin — puhelimen voi lukita, ääni jatkuu.",
  statusLabel: "Tila",
  statusNotJoined: "ei liitytty",
  statusConnecting: "yhdistetään",
  statusFailed: "epäonnistui",
  statusLeft: "poistuttu",
  statusBadCode: "koodi ei kelpaa",
  statusNotStarted: "tilaisuus ei ole vielä alkanut",
  statusStarting: "käynnistetään kieltäsi — muutama sekunti",
  statusNoLanguage: "kieltäsi ei voitu käynnistää — kokeile toista",
  statusRoomFull: "huone on täynnä — käänny järjestäjien puoleen",
  langNoteEnterCode: "Syötä koodi yllä nähdäksesi tämän tilaisuuden kielet.",
  langNoteOne: (name) => `Tilaisuuden kieli: ${name}.`,
  langNoteMany: (count) => `Tilaisuus on ${count} kielellä.`,
  langNoteUnreadable: "Huonetta ei voitu lukea — näytetään kaikki kielet.",
  langNoteNotOpen: "Tilaisuus ei ole vielä alkanut — kielet ilmestyvät, kun se alkaa.",
  langNoteOnDemand:
    "Tällä kielellä ei vielä puhuta — paina ”Aloita kuuntelu”, se käynnistyy muutamassa sekunnissa.",
  youListen: "Kuuntelet kielellä",
  soundTurnOn: "Laita ääni päälle",
  soundTurnOff: "Laita ääni pois",
  noteSoundOn: "Voit lukita puhelimen tai laittaa sen taskuun — ääni jatkuu.",
  noteSoundOff:
    "Ääni on pois — paina ”Laita ääni päälle”, kun kuulokkeet ovat korvissa. Sanat alla jatkuvat.",
  leave: "Poistu hiljaa",
  tallyConnected: "Yhdistetty",
  tallyNoAudio: "Ei ääntä",
  tallyReconnecting: "Yhdistetään uudelleen",
  tallyLost: "Yhteys katkesi",
  capConnecting: "Yhdistetään sanoja…",
  capWaiting: "Odotetaan ensimmäisiä sanoja…",
  capNone: "Tämä tilaisuus ei lähetä sanoja — vain ääni.",
};

const SV: Partial<ListenerStrings> = {
  greeting: "Välkommen",
  roomCodeLabel: "Rumskod",
  languageLabel: "Språk",
  joinButton: "Börja lyssna",
  joinNote:
    "Koden visas på skärmen vid ljudbordet. Sätt i dina hörlurar — du kan låsa telefonen, ljudet fortsätter.",
  statusLabel: "Status",
  statusNotJoined: "inte ansluten",
  statusConnecting: "ansluter",
  statusFailed: "misslyckades",
  statusLeft: "lämnade",
  statusBadCode: "koden är ogiltig",
  statusNotStarted: "gudstjänsten har inte börjat än",
  statusStarting: "startar ditt språk — några sekunder",
  statusNoLanguage: "kunde inte starta ditt språk — prova ett annat",
  statusRoomFull: "rummet är fullt — fråga arrangörerna",
  langNoteEnterCode: "Ange koden ovan för att se gudstjänstens språk.",
  langNoteOne: (name) => `Gudstjänstens språk: ${name}.`,
  langNoteMany: (count) => `Gudstjänsten hålls på ${count} språk.`,
  langNoteUnreadable: "Kunde inte läsa rummet — visar alla språk.",
  langNoteNotOpen: "Gudstjänsten har inte börjat än — språken visas när den börjar.",
  langNoteOnDemand:
    "Ingen talar det här språket än — tryck på ”Börja lyssna”, det startar på några sekunder.",
  youListen: "Du lyssnar på",
  soundTurnOn: "Sätt på ljudet",
  soundTurnOff: "Stäng av ljudet",
  noteSoundOn: "Du kan låsa telefonen eller stoppa den i fickan — ljudet fortsätter.",
  noteSoundOff:
    "Ljudet är av — tryck på ”Sätt på ljudet” när hörlurarna sitter i. Orden nedan fortsätter.",
  leave: "Lämna tyst",
  tallyConnected: "Ansluten",
  tallyNoAudio: "Inget ljud",
  tallyReconnecting: "Återansluter",
  tallyLost: "Signalen borta",
  capConnecting: "Kopplar upp orden…",
  capWaiting: "Väntar på de första orden…",
  capNone: "Den här gudstjänsten skickar inga ord — bara ljud.",
};

const NO: Partial<ListenerStrings> = {
  greeting: "Velkommen",
  roomCodeLabel: "Romkode",
  languageLabel: "Språk",
  joinButton: "Begynn å lytte",
  joinNote:
    "Koden vises på skjermen ved lydpulten. Sett inn ørepluggene — du kan låse telefonen, lyden fortsetter.",
  statusLabel: "Status",
  statusNotJoined: "ikke tilkoblet",
  statusConnecting: "kobler til",
  statusFailed: "mislyktes",
  statusLeft: "forlot",
  statusBadCode: "koden er ugyldig",
  statusNotStarted: "gudstjenesten har ikke startet ennå",
  statusStarting: "starter språket ditt — noen sekunder",
  statusNoLanguage: "kunne ikke starte språket ditt — prøv et annet",
  statusRoomFull: "rommet er fullt — spør arrangørene",
  langNoteEnterCode: "Skriv inn koden over for å se språkene i denne gudstjenesten.",
  langNoteOne: (name) => `Gudstjenestens språk: ${name}.`,
  langNoteMany: (count) => `Gudstjenesten holdes på ${count} språk.`,
  langNoteUnreadable: "Kunne ikke lese rommet — viser alle språk.",
  langNoteNotOpen: "Gudstjenesten har ikke startet ennå — språkene dukker opp når den gjør det.",
  langNoteOnDemand:
    "Ingen snakker dette språket ennå — trykk «Begynn å lytte», det starter på noen sekunder.",
  youListen: "Du lytter på",
  soundTurnOn: "Slå på lyden",
  soundTurnOff: "Slå av lyden",
  noteSoundOn: "Du kan låse telefonen eller legge den i lomma — lyden fortsetter.",
  noteSoundOff:
    "Lyden er av — trykk «Slå på lyden» når ørepluggene sitter i. Ordene under fortsetter.",
  leave: "Forlat stille",
  tallyConnected: "Tilkoblet",
  tallyNoAudio: "Ingen lyd",
  tallyReconnecting: "Kobler til igjen",
  tallyLost: "Mistet signal",
  capConnecting: "Kobler til ordene…",
  capWaiting: "Venter på de første ordene…",
  capNone: "Denne gudstjenesten sender ikke ord — bare lyd.",
};

const DA: Partial<ListenerStrings> = {
  greeting: "Velkommen",
  roomCodeLabel: "Rumkode",
  languageLabel: "Sprog",
  joinButton: "Begynd at lytte",
  joinNote:
    "Koden vises på skærmen ved lydpulten. Sæt dine høretelefoner i — du kan låse telefonen, lyden fortsætter.",
  statusLabel: "Status",
  statusNotJoined: "ikke tilsluttet",
  statusConnecting: "forbinder",
  statusFailed: "mislykkedes",
  statusLeft: "forlod",
  statusBadCode: "koden er ugyldig",
  statusNotStarted: "gudstjenesten er ikke begyndt endnu",
  statusStarting: "starter dit sprog — et par sekunder",
  statusNoLanguage: "kunne ikke starte dit sprog — prøv et andet",
  statusRoomFull: "rummet er fuldt — spørg arrangørerne",
  langNoteEnterCode: "Indtast koden ovenfor for at se gudstjenestens sprog.",
  langNoteOne: (name) => `Gudstjenestens sprog: ${name}.`,
  langNoteMany: (count) => `Gudstjenesten holdes på ${count} sprog.`,
  langNoteUnreadable: "Kunne ikke læse rummet — viser alle sprog.",
  langNoteNotOpen: "Gudstjenesten er ikke begyndt endnu — sprogene dukker op, når den begynder.",
  langNoteOnDemand:
    "Ingen taler dette sprog endnu — tryk på ”Begynd at lytte”, det starter om et par sekunder.",
  youListen: "Du lytter på",
  soundTurnOn: "Slå lyden til",
  soundTurnOff: "Slå lyden fra",
  noteSoundOn: "Du kan låse telefonen eller lægge den i lommen — lyden fortsætter.",
  noteSoundOff:
    "Lyden er slået fra — tryk på ”Slå lyden til”, når høretelefonerne sidder i. Ordene nedenfor fortsætter.",
  leave: "Forlad stille",
  tallyConnected: "Forbundet",
  tallyNoAudio: "Ingen lyd",
  tallyReconnecting: "Forbinder igen",
  tallyLost: "Signal mistet",
  capConnecting: "Forbinder ordene…",
  capWaiting: "Venter på de første ord…",
  capNone: "Denne gudstjeneste sender ikke ord — kun lyd.",
};

const DE: Partial<ListenerStrings> = {
  greeting: "Willkommen",
  roomCodeLabel: "Raumcode",
  languageLabel: "Sprache",
  joinButton: "Zuhören starten",
  joinNote:
    "Der Code steht auf dem Bildschirm am Mischpult. Kopfhörer einstecken — du kannst das Handy sperren, der Ton läuft weiter.",
  statusLabel: "Status",
  statusNotJoined: "nicht verbunden",
  statusConnecting: "verbinde",
  statusFailed: "fehlgeschlagen",
  statusLeft: "verlassen",
  statusBadCode: "dieser Code ist ungültig",
  statusNotStarted: "der Gottesdienst hat noch nicht begonnen",
  statusStarting: "deine Sprache wird gestartet — ein paar Sekunden",
  statusNoLanguage: "deine Sprache konnte nicht gestartet werden — probiere eine andere",
  statusRoomFull: "dieser Raum ist voll — bitte wende dich an die Veranstalter",
  langNoteEnterCode: "Gib oben den Code ein, um die Sprachen dieses Gottesdienstes zu sehen.",
  langNoteOne: (name) => `Sprache des Gottesdienstes: ${name}.`,
  langNoteMany: (count) => `Dieser Gottesdienst läuft in ${count} Sprachen.`,
  langNoteUnreadable: "Dieser Raum war nicht lesbar — es werden alle Sprachen angezeigt.",
  langNoteNotOpen:
    "Der Gottesdienst hat noch nicht begonnen — die Sprachen erscheinen, sobald er startet.",
  langNoteOnDemand:
    "Diese Sprache wird noch nicht gesprochen — tippe auf „Zuhören starten“, sie startet in wenigen Sekunden.",
  youListen: "Du hörst auf",
  soundTurnOn: "Ton einschalten",
  soundTurnOff: "Ton ausschalten",
  noteSoundOn: "Du kannst das Handy sperren oder einstecken — der Ton läuft weiter.",
  noteSoundOff:
    "Der Ton ist aus — tippe auf „Ton einschalten“, wenn die Kopfhörer drin sind. Die Worte unten laufen weiter.",
  leave: "Leise verlassen",
  tallyConnected: "Verbunden",
  tallyNoAudio: "Kein Ton",
  tallyReconnecting: "Verbinde neu",
  tallyLost: "Signal verloren",
  capConnecting: "Die Worte werden verbunden…",
  capWaiting: "Warte auf die ersten Worte…",
  capNone: "Dieser Gottesdienst sendet keine Worte — nur Ton.",
};

const ES: Partial<ListenerStrings> = {
  greeting: "Bienvenido",
  roomCodeLabel: "Código de sala",
  languageLabel: "Idioma",
  joinButton: "Empezar a escuchar",
  joinNote:
    "El código está en la pantalla de la mesa de sonido. Ponte los auriculares — puedes bloquear el teléfono, el audio sigue.",
  statusLabel: "Estado",
  statusNotJoined: "sin conectar",
  statusConnecting: "conectando",
  statusFailed: "falló",
  statusLeft: "saliste",
  statusBadCode: "ese código no es válido",
  statusNotStarted: "el servicio aún no ha empezado",
  statusStarting: "iniciando tu idioma — unos segundos",
  statusNoLanguage: "no se pudo iniciar tu idioma — prueba con otro",
  statusRoomFull: "esta sala está llena — consulta a los organizadores",
  langNoteEnterCode: "Escribe el código arriba para ver los idiomas de este servicio.",
  langNoteOne: (name) => `Idioma del servicio: ${name}.`,
  langNoteMany: (count) => `Este servicio está en ${count} idiomas.`,
  langNoteUnreadable: "No se pudo leer esta sala — se muestran todos los idiomas.",
  langNoteNotOpen: "El servicio aún no ha empezado — los idiomas aparecerán cuando empiece.",
  langNoteOnDemand:
    "Todavía nadie habla en este idioma — toca «Empezar a escuchar» y empezará en unos segundos.",
  youListen: "Estás escuchando en",
  soundTurnOn: "Activar el sonido",
  soundTurnOff: "Silenciar el sonido",
  noteSoundOn: "Puedes bloquear el teléfono o guardarlo en el bolsillo — el audio sigue.",
  noteSoundOff:
    "El sonido está apagado — toca «Activar el sonido» cuando tengas los auriculares puestos. Las palabras de abajo siguen.",
  leave: "Salir en silencio",
  tallyConnected: "Conectado",
  tallyNoAudio: "Sin audio",
  tallyReconnecting: "Reconectando",
  tallyLost: "Señal perdida",
  capConnecting: "Conectando las palabras…",
  capWaiting: "Esperando las primeras palabras…",
  capNone: "Este servicio no envía las palabras — solo audio.",
};

const PT: Partial<ListenerStrings> = {
  greeting: "Bem-vindo",
  roomCodeLabel: "Código da sala",
  languageLabel: "Idioma",
  joinButton: "Começar a ouvir",
  joinNote:
    "O código está na tela da mesa de som. Coloque os seus fones — pode bloquear o telefone, o áudio continua.",
  statusLabel: "Estado",
  statusNotJoined: "não conectado",
  statusConnecting: "conectando",
  statusFailed: "falhou",
  statusLeft: "saiu",
  statusBadCode: "esse código não é válido",
  statusNotStarted: "o culto ainda não começou",
  statusStarting: "iniciando o seu idioma — alguns segundos",
  statusNoLanguage: "não foi possível iniciar o seu idioma — tente outro",
  statusRoomFull: "esta sala está cheia — fale com os organizadores",
  langNoteEnterCode: "Digite o código acima para ver os idiomas deste culto.",
  langNoteOne: (name) => `Idioma do culto: ${name}.`,
  langNoteMany: (count) => `Este culto está em ${count} idiomas.`,
  langNoteUnreadable: "Não foi possível ler esta sala — mostrando todos os idiomas.",
  langNoteNotOpen: "O culto ainda não começou — os idiomas aparecem quando ele começar.",
  langNoteOnDemand:
    "Ainda ninguém fala neste idioma — toque em «Começar a ouvir» e ele começa em alguns segundos.",
  youListen: "Você está ouvindo em",
  soundTurnOn: "Ligar o som",
  soundTurnOff: "Desligar o som",
  noteSoundOn: "Você pode bloquear o telefone ou colocá-lo no bolso — o áudio continua.",
  noteSoundOff:
    "O som está desligado — toque em «Ligar o som» quando estiver com os fones. As palavras abaixo continuam.",
  leave: "Sair em silêncio",
  tallyConnected: "Conectado",
  tallyNoAudio: "Sem áudio",
  tallyReconnecting: "Reconectando",
  tallyLost: "Sinal perdido",
  capConnecting: "Conectando as palavras…",
  capWaiting: "Esperando as primeiras palavras…",
  capNone: "Este culto não envia as palavras — apenas áudio.",
};

const FR: Partial<ListenerStrings> = {
  greeting: "Bienvenue",
  roomCodeLabel: "Code de salle",
  languageLabel: "Langue",
  joinButton: "Commencer à écouter",
  joinNote:
    "Le code est affiché à la console de son. Mettez vos écouteurs — vous pouvez verrouiller le téléphone, le son continue.",
  statusLabel: "État",
  statusNotJoined: "non connecté",
  statusConnecting: "connexion",
  statusFailed: "échec",
  statusLeft: "vous êtes parti",
  statusBadCode: "ce code n’est pas valide",
  statusNotStarted: "le culte n’a pas encore commencé",
  statusStarting: "démarrage de votre langue — quelques secondes",
  statusNoLanguage: "impossible de démarrer votre langue — essayez-en une autre",
  statusRoomFull: "cette salle est pleine — adressez-vous aux organisateurs",
  langNoteEnterCode: "Saisissez le code ci-dessus pour voir les langues de ce culte.",
  langNoteOne: (name) => `Langue du culte : ${name}.`,
  langNoteMany: (count) => `Ce culte est en ${count} langues.`,
  langNoteUnreadable: "Impossible de lire cette salle — toutes les langues sont affichées.",
  langNoteNotOpen: "Le culte n’a pas encore commencé — les langues apparaîtront à ce moment-là.",
  langNoteOnDemand:
    "Personne ne parle encore cette langue — appuyez sur « Commencer à écouter », elle démarre en quelques secondes.",
  youListen: "Vous écoutez en",
  soundTurnOn: "Activer le son",
  soundTurnOff: "Couper le son",
  noteSoundOn:
    "Vous pouvez verrouiller le téléphone ou le mettre dans votre poche — le son continue.",
  noteSoundOff:
    "Le son est coupé — appuyez sur « Activer le son » une fois vos écouteurs en place. Les mots ci-dessous continuent.",
  leave: "Partir discrètement",
  tallyConnected: "Connecté",
  tallyNoAudio: "Pas de son",
  tallyReconnecting: "Reconnexion",
  tallyLost: "Signal perdu",
  capConnecting: "Connexion des mots…",
  capWaiting: "En attente des premiers mots…",
  capNone: "Ce culte n’envoie pas les mots — audio uniquement.",
};

const IT: Partial<ListenerStrings> = {
  greeting: "Benvenuto",
  roomCodeLabel: "Codice sala",
  languageLabel: "Lingua",
  joinButton: "Inizia ad ascoltare",
  joinNote:
    "Il codice è sullo schermo al banco audio. Metti gli auricolari — puoi bloccare il telefono, l’audio continua.",
  statusLabel: "Stato",
  statusNotJoined: "non connesso",
  statusConnecting: "connessione",
  statusFailed: "non riuscito",
  statusLeft: "uscito",
  statusBadCode: "questo codice non è valido",
  statusNotStarted: "il culto non è ancora iniziato",
  statusStarting: "avvio della tua lingua — pochi secondi",
  statusNoLanguage: "non è stato possibile avviare la tua lingua — provane un’altra",
  statusRoomFull: "questa sala è piena — rivolgiti agli organizzatori",
  langNoteEnterCode: "Inserisci il codice qui sopra per vedere le lingue di questo culto.",
  langNoteOne: (name) => `Lingua del culto: ${name}.`,
  langNoteMany: (count) => `Questo culto è in ${count} lingue.`,
  langNoteUnreadable: "Non è stato possibile leggere questa sala — mostriamo tutte le lingue.",
  langNoteNotOpen: "Il culto non è ancora iniziato — le lingue appariranno quando inizierà.",
  langNoteOnDemand:
    "Nessuno parla ancora questa lingua — tocca «Inizia ad ascoltare», parte in pochi secondi.",
  youListen: "Stai ascoltando in",
  soundTurnOn: "Attiva l’audio",
  soundTurnOff: "Disattiva l’audio",
  noteSoundOn: "Puoi bloccare il telefono o metterlo in tasca — l’audio continua.",
  noteSoundOff:
    "L’audio è disattivato — tocca «Attiva l’audio» quando hai gli auricolari. Le parole qui sotto continuano.",
  leave: "Esci in silenzio",
  tallyConnected: "Connesso",
  tallyNoAudio: "Nessun audio",
  tallyReconnecting: "Riconnessione",
  tallyLost: "Segnale perso",
  capConnecting: "Collegamento delle parole…",
  capWaiting: "In attesa delle prime parole…",
  capNone: "Questo culto non invia le parole — solo audio.",
};

const ZH: Partial<ListenerStrings> = {
  greeting: "欢迎",
  roomCodeLabel: "房间代码",
  languageLabel: "语言",
  joinButton: "开始收听",
  joinNote: "代码显示在音控台的屏幕上。戴上耳机——手机可以锁屏，声音会继续播放。",
  statusLabel: "状态",
  statusNotJoined: "未加入",
  statusConnecting: "连接中",
  statusFailed: "失败",
  statusLeft: "已离开",
  statusBadCode: "此代码无效",
  statusNotStarted: "聚会尚未开始",
  statusStarting: "正在启动你的语言——几秒钟",
  statusNoLanguage: "无法启动你的语言——请选择其他语言",
  statusRoomFull: "此房间已满——请联系主办方",
  langNoteEnterCode: "在上面输入代码，即可看到本次聚会的语言。",
  langNoteOne: (name) => `聚会语言：${name}`,
  langNoteMany: (count) => `本次聚会有 ${count} 种语言。`,
  langNoteUnreadable: "无法读取此房间——显示全部语言。",
  langNoteNotOpen: "聚会尚未开始——开始后就会显示语言。",
  langNoteOnDemand:
    "目前还没有人讲这种语言——点击「开始收听」，几秒钟后就会开始。",
  youListen: "您正在收听",
  soundTurnOn: "打开声音",
  soundTurnOff: "关闭声音",
  noteSoundOn: "可以锁屏或把手机放进口袋——声音会继续播放。",
  noteSoundOff: "声音已关闭——戴好耳机后点击「打开声音」。下面的文字会继续。",
  leave: "安静离开",
  tallyConnected: "已连接",
  tallyNoAudio: "没有声音",
  tallyReconnecting: "重新连接中",
  tallyLost: "信号中断",
  capConnecting: "正在接入文字……",
  capWaiting: "等待第一句话……",
  capNone: "本次聚会不发送文字——仅有声音。",
};

const JA: Partial<ListenerStrings> = {
  greeting: "ようこそ",
  roomCodeLabel: "ルームコード",
  languageLabel: "言語",
  joinButton: "聴き始める",
  joinNote:
    "コードは音響卓の画面に表示されています。イヤホンを着けてください——画面をロックしても音声は続きます。",
  statusLabel: "状態",
  statusNotJoined: "未参加",
  statusConnecting: "接続中",
  statusFailed: "失敗しました",
  statusLeft: "退出しました",
  statusBadCode: "このコードは無効です",
  statusNotStarted: "礼拝はまだ始まっていません",
  statusStarting: "あなたの言語を開始しています——数秒",
  statusNoLanguage: "あなたの言語を開始できませんでした——ほかの言語をお選びください",
  statusRoomFull: "このルームは満員です——主催者にお尋ねください",
  langNoteEnterCode: "上にコードを入力すると、この礼拝の言語が表示されます。",
  langNoteOne: (name) => `礼拝の言語：${name}`,
  langNoteMany: (count) => `この礼拝は ${count} 言語で行われます。`,
  langNoteUnreadable: "このルームを読み取れませんでした——すべての言語を表示しています。",
  langNoteNotOpen: "礼拝はまだ始まっていません——始まると言語が表示されます。",
  langNoteOnDemand:
    "この言語はまだ話されていません——「聴き始める」を押すと、数秒で始まります。",
  youListen: "この言語で聴いています",
  soundTurnOn: "音を出す",
  soundTurnOff: "音を消す",
  noteSoundOn: "画面をロックしてもポケットに入れても、音声は続きます。",
  noteSoundOff: "音は消えています——イヤホンを着けたら「音を出す」を押してください。下の言葉は続きます。",
  leave: "静かに退出",
  tallyConnected: "接続済み",
  tallyNoAudio: "音声なし",
  tallyReconnecting: "再接続中",
  tallyLost: "信号が途切れました",
  capConnecting: "言葉を接続しています…",
  capWaiting: "最初の言葉を待っています…",
  capNone: "この礼拝は言葉を送っていません——音声のみです。",
};

const KO: Partial<ListenerStrings> = {
  greeting: "환영합니다",
  roomCodeLabel: "방 코드",
  languageLabel: "언어",
  joinButton: "듣기 시작",
  joinNote: "코드는 음향 조정석 화면에 있습니다. 이어폰을 끼세요 — 휴대폰을 잠가도 소리는 계속됩니다.",
  statusLabel: "상태",
  statusNotJoined: "참여 안 함",
  statusConnecting: "연결 중",
  statusFailed: "실패",
  statusLeft: "나감",
  statusBadCode: "이 코드는 올바르지 않습니다",
  statusNotStarted: "예배가 아직 시작되지 않았습니다",
  statusStarting: "언어를 시작하는 중 — 몇 초",
  statusNoLanguage: "언어를 시작할 수 없습니다 — 다른 언어를 선택해 주세요",
  statusRoomFull: "이 방은 가득 찼습니다 — 주최 측에 문의해 주세요",
  langNoteEnterCode: "위에 코드를 입력하면 이 예배의 언어가 표시됩니다.",
  langNoteOne: (name) => `예배 언어: ${name}`,
  langNoteMany: (count) => `이 예배는 ${count}개 언어로 진행됩니다.`,
  langNoteUnreadable: "이 방을 읽을 수 없습니다 — 모든 언어를 표시합니다.",
  langNoteNotOpen: "예배가 아직 시작되지 않았습니다 — 시작되면 언어가 표시됩니다.",
  langNoteOnDemand:
    "이 언어는 아직 나오지 않습니다 — 「듣기 시작」을 누르면 몇 초 후에 시작됩니다.",
  youListen: "이 언어로 듣고 있습니다",
  soundTurnOn: "소리 켜기",
  soundTurnOff: "소리 끄기",
  noteSoundOn: "휴대폰을 잠그거나 주머니에 넣어도 소리는 계속됩니다.",
  noteSoundOff: "소리가 꺼져 있습니다 — 이어폰을 끼고 「소리 켜기」를 누르세요. 아래 말씀은 계속됩니다.",
  leave: "조용히 나가기",
  tallyConnected: "연결됨",
  tallyNoAudio: "소리 없음",
  tallyReconnecting: "다시 연결 중",
  tallyLost: "신호 끊김",
  capConnecting: "말씀을 연결하는 중…",
  capWaiting: "첫 말씀을 기다리는 중…",
  capNone: "이 예배는 말씀을 보내지 않습니다 — 소리만 제공됩니다.",
};

const HI: Partial<ListenerStrings> = {
  greeting: "स्वागत है",
  roomCodeLabel: "रूम कोड",
  languageLabel: "भाषा",
  joinButton: "सुनना शुरू करें",
  joinNote:
    "कोड साउंड डेस्क की स्क्रीन पर है। अपने ईयरफ़ोन लगाएँ — फ़ोन लॉक करने पर भी आवाज़ चलती रहती है।",
  statusLabel: "स्थिति",
  statusNotJoined: "जुड़े नहीं",
  statusConnecting: "जुड़ रहे हैं",
  statusFailed: "विफल",
  statusLeft: "बाहर आ गए",
  statusBadCode: "यह कोड सही नहीं है",
  statusNotStarted: "सेवा अभी शुरू नहीं हुई",
  statusStarting: "आपकी भाषा शुरू हो रही है — कुछ सेकंड",
  statusNoLanguage: "आपकी भाषा शुरू नहीं हो सकी — कोई दूसरी चुनें",
  statusRoomFull: "यह कमरा भर गया है — कृपया आयोजकों से पूछें",
  langNoteEnterCode: "ऊपर कोड डालें ताकि इस सेवा की भाषाएँ दिखें।",
  langNoteOne: (name) => `सेवा की भाषा: ${name}`,
  langNoteMany: (count) => `यह सेवा ${count} भाषाओं में है।`,
  langNoteUnreadable: "यह रूम पढ़ा नहीं जा सका — सभी भाषाएँ दिखाई जा रही हैं।",
  langNoteNotOpen: "सेवा अभी शुरू नहीं हुई — शुरू होने पर भाषाएँ दिखेंगी।",
  langNoteOnDemand:
    "इस भाषा में अभी कोई नहीं बोल रहा — «सुनना शुरू करें» दबाएँ, कुछ सेकंड में शुरू हो जाएगी।",
  youListen: "आप सुन रहे हैं",
  soundTurnOn: "आवाज़ चालू करें",
  soundTurnOff: "आवाज़ बंद करें",
  noteSoundOn: "आप फ़ोन लॉक कर सकते हैं या जेब में रख सकते हैं — आवाज़ चलती रहेगी।",
  noteSoundOff:
    "आवाज़ बंद है — ईयरफ़ोन लगाकर «आवाज़ चालू करें» दबाएँ। नीचे के शब्द आते रहेंगे।",
  leave: "चुपचाप बाहर जाएँ",
  tallyConnected: "जुड़ा हुआ",
  tallyNoAudio: "कोई आवाज़ नहीं",
  tallyReconnecting: "फिर से जुड़ रहे हैं",
  tallyLost: "सिग्नल टूटा",
  capConnecting: "शब्द जोड़े जा रहे हैं…",
  capWaiting: "पहले शब्दों की प्रतीक्षा…",
  capNone: "यह सेवा शब्द नहीं भेज रही — केवल आवाज़।",
};

const ID: Partial<ListenerStrings> = {
  greeting: "Selamat datang",
  roomCodeLabel: "Kode ruang",
  languageLabel: "Bahasa",
  joinButton: "Mulai mendengarkan",
  joinNote:
    "Kode ada di layar meja suara. Pasang earphone — ponsel boleh dikunci, suaranya tetap jalan.",
  statusLabel: "Status",
  statusNotJoined: "belum bergabung",
  statusConnecting: "menghubungkan",
  statusFailed: "gagal",
  statusLeft: "keluar",
  statusBadCode: "kode itu tidak valid",
  statusNotStarted: "ibadah belum dimulai",
  statusStarting: "memulai bahasa Anda — beberapa detik",
  statusNoLanguage: "bahasa Anda tidak bisa dimulai — coba yang lain",
  statusRoomFull: "ruangan ini penuh — silakan hubungi panitia",
  langNoteEnterCode: "Masukkan kode di atas untuk melihat bahasa ibadah ini.",
  langNoteOne: (name) => `Bahasa ibadah: ${name}.`,
  langNoteMany: (count) => `Ibadah ini tersedia dalam ${count} bahasa.`,
  langNoteUnreadable: "Ruang ini tidak terbaca — semua bahasa ditampilkan.",
  langNoteNotOpen: "Ibadah belum dimulai — bahasanya muncul saat ibadah dimulai.",
  langNoteOnDemand:
    "Belum ada yang berbahasa ini — tekan «Mulai mendengarkan», akan mulai dalam beberapa detik.",
  youListen: "Anda mendengarkan dalam",
  soundTurnOn: "Nyalakan suara",
  soundTurnOff: "Matikan suara",
  noteSoundOn: "Ponsel boleh dikunci atau dimasukkan ke saku — suaranya tetap jalan.",
  noteSoundOff:
    "Suara dimatikan — tekan «Nyalakan suara» setelah earphone terpasang. Kata-kata di bawah tetap berjalan.",
  leave: "Keluar diam-diam",
  tallyConnected: "Terhubung",
  tallyNoAudio: "Tidak ada suara",
  tallyReconnecting: "Menghubungkan ulang",
  tallyLost: "Sinyal hilang",
  capConnecting: "Menyambungkan kata-kata…",
  capWaiting: "Menunggu kata pertama…",
  capNone: "Ibadah ini tidak mengirim kata — hanya suara.",
};

const VI: Partial<ListenerStrings> = {
  greeting: "Chào mừng",
  roomCodeLabel: "Mã phòng",
  languageLabel: "Ngôn ngữ",
  joinButton: "Bắt đầu nghe",
  joinNote:
    "Mã hiển thị trên màn hình ở bàn âm thanh. Hãy đeo tai nghe — bạn có thể khóa điện thoại, âm thanh vẫn tiếp tục.",
  statusLabel: "Trạng thái",
  statusNotJoined: "chưa tham gia",
  statusConnecting: "đang kết nối",
  statusFailed: "thất bại",
  statusLeft: "đã rời",
  statusBadCode: "mã này không hợp lệ",
  statusNotStarted: "buổi nhóm chưa bắt đầu",
  statusStarting: "đang khởi động ngôn ngữ của bạn — vài giây",
  statusNoLanguage: "không thể khởi động ngôn ngữ của bạn — hãy chọn ngôn ngữ khác",
  statusRoomFull: "phòng này đã đầy — vui lòng hỏi ban tổ chức",
  langNoteEnterCode: "Nhập mã ở trên để xem các ngôn ngữ của buổi nhóm này.",
  langNoteOne: (name) => `Ngôn ngữ của buổi nhóm: ${name}.`,
  langNoteMany: (count) => `Buổi nhóm này có ${count} ngôn ngữ.`,
  langNoteUnreadable: "Không đọc được phòng này — hiển thị tất cả ngôn ngữ.",
  langNoteNotOpen: "Buổi nhóm chưa bắt đầu — các ngôn ngữ sẽ hiện khi bắt đầu.",
  langNoteOnDemand:
    "Chưa có ai nói ngôn ngữ này — nhấn «Bắt đầu nghe», sẽ bắt đầu sau vài giây.",
  youListen: "Bạn đang nghe bằng",
  soundTurnOn: "Bật âm thanh",
  soundTurnOff: "Tắt âm thanh",
  noteSoundOn: "Bạn có thể khóa điện thoại hoặc bỏ vào túi — âm thanh vẫn tiếp tục.",
  noteSoundOff:
    "Âm thanh đang tắt — nhấn «Bật âm thanh» khi đã đeo tai nghe. Các dòng chữ bên dưới vẫn tiếp tục.",
  leave: "Rời đi lặng lẽ",
  tallyConnected: "Đã kết nối",
  tallyNoAudio: "Không có âm thanh",
  tallyReconnecting: "Đang kết nối lại",
  tallyLost: "Mất tín hiệu",
  capConnecting: "Đang kết nối lời…",
  capWaiting: "Đang chờ những lời đầu tiên…",
  capNone: "Buổi nhóm này không gửi lời — chỉ có âm thanh.",
};

/// Norwegian arrives as "nb" from Azure and "no" from Gemini; both are the same
/// language to the person reading the page.
const TABLES: Record<string, Partial<ListenerStrings>> = {
  et: ET,
  ru: RU,
  uk: UK,
  lv: LV,
  lt: LT,
  fi: FI,
  sv: SV,
  no: NO,
  nb: NO,
  da: DA,
  de: DE,
  es: ES,
  pt: PT,
  fr: FR,
  it: IT,
  zh: ZH,
  ja: JA,
  ko: KO,
  hi: HI,
  id: ID,
  vi: VI,
};

/// The base tag of anything a browser or a console might hand us — "et-EE",
/// "pt_BR", "ZH-Hans" all reduce to the entry they should read.
export function baseLanguage(code: string): string {
  return code.toLowerCase().split(/[-_]/)[0] ?? "";
}

/// Two codes for one language, folded to the one this page uses. Norwegian is
/// the case in hand: a phone reports `nb-NO`, the console's menu says `no`,
/// and a congregant reading either wants the same "Norsk". Both spellings keep
/// their own entries in the tables below so a caller that never canonicalizes
/// still lands; this is for the caller that has to MATCH one against the other
/// — the picker's auto-select — where a base-tag comparison alone would miss.
const ALIASES: Record<string, string> = { nb: "no" };

/// The base tag with aliases folded: what two codes must agree on to be the
/// same language to the person holding the phone.
export function canonicalLanguage(code: string): string {
  const base = baseLanguage(code);
  return ALIASES[base] ?? base;
}

/// The UI in `code`'s language, English filling any gap. Never throws and never
/// returns a partial object: a caller can always read every field.
export function stringsFor(code: string): ListenerStrings {
  const table = TABLES[baseLanguage(code)];
  return table ? { ...EN, ...table } : EN;
}

/// How this language's own speakers write its name, or `fallback` (the
/// console's English name) when we don't know it.
export function nativeLanguageName(code: string, fallback: string): string {
  return NATIVE_NAMES[baseLanguage(code)] ?? fallback;
}

/// True when the page can actually talk to someone in this language, as opposed
/// to falling back to English around a translated language name.
export function hasStringsFor(code: string): boolean {
  return baseLanguage(code) === "en" || baseLanguage(code) in TABLES;
}

/// Every language this page can write ITSELF in, canonical tags only — "nb" is
/// the same language as "no" to the person reading it, and appears here once.
///
/// This set is the boundary of what a congregant may ask a console to start:
/// GEMINI_TARGETS is held equal to it by listenerStrings.test.ts, in both
/// directions. Two failures that check stops. A target with no table would put
/// a congregant in front of an English page after asking for Korean, which is
/// the half-translation this file exists to prevent; a table with no target
/// would offer a language in the picker that no feed could ever be started in,
/// which is worse — silence they chose.
export function localizedLanguages(): string[] {
  return ["en", ...Object.keys(TABLES).filter((code) => code !== "nb")];
}
