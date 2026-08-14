# Tõlkeheli testimine telefonis

> Estonian translation of `LISTENER-TESTING.md`. Button and status names are left
> in English on purpose — the app's own interface is in English, so the testers
> need to recognise the words they will actually see on screen.

## Mis see on

Nüüd saab otsetõlget kuulata **oma telefonist ja oma kõrvaklappidega**, ilma et
peaks vastuvõtjat laenutama.

Puldiarvuti saadab tõlgitud heli kiriku wifi kaudu otse igasse telefoni. Heli ei
välju majast ja lisaseadmeid pole vaja — kõik teeb ära seesama sülearvuti, mis
juba praegu tõlget jooksutab.

Ühe telefoniga see juba töötab. Enne kui seda üritusel kasutame, on vaja teada,
kas see töötab **teie** telefonides. Just selleks need testid on.

## Enne alustamist

- **Telefon peab olema samas wifi-võrgus kui sülearvuti.** Mitte mobiilses
  andmesides. See on kõige sagedasem põhjus, miks ühendust ei teki — telefon ja
  arvuti suhtlevad omavahel otse, seega peavad nad olema samas võrgus.
- Võta kaasa **kõrvaklapid** (juhtmega või Bluetooth, mõlemad sobivad).
- Pult, mis töötab samas wifi-võrgus olevas sülearvutis.

## Puldi käivitamine

Käivita see nagu tavaliselt, ühe lisasammuga — kuulajate voogedastus on välja
lülitatud, kuni selle sisse lülitad, ja see seade jäetakse meelde arvuti kaupa,
seega tuleb see linnuke teha just selles sülearvutis, mida kasutad.

1. Ava **church-translate-token-nine.vercel.app**
2. **Settings** → Preferences → tee linnuke **Listeners on their phones**
3. Kontrolli samas ka sisendseadet ja sihtkeelt. Testiks sobib sülearvuti enda
   mikrofon — võid lihtsalt sinna rääkida.
4. Mine tagasi **Live** vaatesse → **Go Live**

Nüüd näitab **Listeners** kaart kuuemärgilist koodi ja QR-koodi. **Show big**
teeb QR-koodi üle terve ekraani, mis on mugav, kui liitub mitu inimest.

Kood on iga kord uus, seega ära kirjuta seda järgmiseks korraks üles — välja
arvatud siis, kui puldis on Settings → Preferences all määratud **Permanent room
code**. Siis on kood iga nädal sama ja QR-koodi saab välja printida.

## Liitumine

**Kõige kiirem viis:** suuna telefoni kaamera puldi Live-vaates oleva
**QR-koodi** peale. Nii avaneb leht koos juba sisestatud koodiga — sul tuleb
ainult keel valida ja vajutada **Alusta kuulamist**.

Või käsitsi:

1. Ava telefonis: **church-translate-token-nine.vercel.app/listen.html**
2. Sisesta **kuuemärgiline kood**, mis on puldi Live-vaates näha.
3. Vali **Keel** alt oma keel.
4. Vajuta **Alusta kuulamist**.

Leht räägib nüüd selles keeles, mille valisid — nupud, märkused, kõik. Anna
kindlasti teada, kui midagi on eesti keeles vale või kohmakas; see on päris
viga, mitte norimine.

**Heli on alguses väljas.** Kui oled ühendatud, pane kõrvaklapid kõrva ja vajuta
**Lülita heli sisse** (kollaselt helendav nupp, millel on kõlari märk). Seni on
telefon vaikne ja näitab ainult sõnu.

Olek peaks umbes viie sekundi jooksul jõudma seisu `Ühendatud`. Räägi nüüd
**sülearvutisse** — kui heli on sisse lülitatud, peaksid mõne sekundi pärast
kuulma telefonist iseennast tõlgituna.

**Kui sa midagi ei kuule, anna sellest kindlasti teada** — see on päris tulemus,
mitte sinu viga.

## Testid

Iga test näitab tulemust ise. Tee ekraanipilt või vajuta **Copy log** ja saada
see.

### 1. Kas heli jääb mängima, kui telefon lukustub? (2 minutit)

Kõige tähtsam test. Jutlus on pikk ja inimesed panevad telefoni tasku.

1. Liitu ja veendu, et kuuled heli.
2. Vajuta **Begin window**.
3. **Lukusta telefon.** Oota vähemalt 30 sekundit. Kuula edasi.
4. Ava lukk, mine lehele tagasi, vajuta **End window**.
5. Vaata tulemust.

`survived a locked screen` tähendab, et õnnestus. `suspended when locked` või
`partial` tähendab, et ei õnnestunud — anna teada mõlemal juhul, mõlemad on meile
vajalikud.

### 2. Kas see peab vastu terve teenistuse? (40 minutit, taustal)

Sama mis eelmine, ainult palju pikem. Vajuta **Begin window**, pane telefon
kuhugi ära, tegele 40 minutit millegi muuga, siis tule tagasi ja vajuta **End
window**.

Keegi ei pea 40 minutit rääkima — jäta pult tööle ja lase ruumis vaikus olla. Me
testime, kas telefon püsib ühenduses, mitte seda, mida see kuuleb. Lõpuks pane
pult kinni: töötav pult kulutab kogu selle aja tasulist tõlkekrediiti.

### 3. Energiasäästurežiim (2 minutit)

Lülita sisse energiasäästurežiim (iPhone) või akusäästja (Android) ja korda testi
number 1. Telefonid käituvad tühjeneva akuga teistmoodi ja üritusel on kellelgi
kindlasti aku otsa saamas.

### 4. Mitu telefoni korraga

Liituge kaks või kolm inimest korraga ja kontrollige, et kõik kuulevad heli.
Puldis olev kuulajate arv peaks kattuma sellega, mitu teid liitus.

Kui kaks teist valivad **erineva keele**, peaks kumbki kuulma oma keelt — seda
tasub kontrollida, sest just seda üritusel vaja läheb.

## Mida tagasi saata

Iga testi kohta:

- **Telefoni mudel ja süsteemi versioon** (nt „iPhone 14, iOS 26.1" või
  „Pixel 8, Android 15")
- Kas sa **kuulsid** heli
- **Tulemus**, mille leht näitas
- Logi, kui test ebaõnnestus

Telefoni ja versiooni info on tähtsam, kui esmapilgul tundub. Ainus seni
õnnestunud test tehti iOS-i beetaversiooniga, mida üritusel kellelgi ei ole —
seega on just tavaline, ajakohane telefon see, mille kohta andmed puuduvad.

## Kui see ei tööta

Pole midagi hullu, testimine on täpselt selle jaoks. Kasulik on ära märkida:

- **Jääb olekusse `ühendan` või näitab `ebaõnnestus`** — peaaegu alati on asi
  wifis. Kontrolli, et telefon ei kasutaks mobiilset andmesidet ja et see on
  samas võrgus kui sülearvuti, mitte külalisvõrgus.
- **Näitab „teenistus pole veel alanud"** — pult ei ole veel eetris. Leht
  kontrollib ise edasi; jäta see lahti.
- **Näitab `Ühendatud`, aga heli ei ole** — kontrolli kõigepealt, kas vajutasid
  **Lülita heli sisse**. Kui vajutasid, on see kõige väärtuslikum viga, millest
  teada anda. Saada kindlasti logi.
- **Töötas ja jäi siis vait** — märgi umbkaudu, millal see juhtus ja mida sa
  vahetult enne tegid (lukustasid telefoni, vahetasid rakendust, tuli kõne).
