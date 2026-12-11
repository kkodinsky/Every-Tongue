# Tõlkeheli testimine telefonis

> Estonian translation of `LISTENER-TESTING.md`. Console button names are left
> in English on purpose — the console's own interface is in English. The phone
> page speaks Estonian, so its buttons and status words appear here as the
> testers will actually see them on screen.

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

1. Ava konsool (`/console` selle paigalduse aadressil)
2. **Settings** → Phones & QR code → tee linnuke **Listeners on their phones**
3. Kontrolli samas ka sisendseadet ja sihtkeelt. Testiks sobib sülearvuti enda
   mikrofon — võid lihtsalt sinna rääkida.
4. Mine tagasi **Live** vaatesse → **Go Live**

Nüüd näitab **Listeners** kaart kuuemärgilist koodi ja QR-koodi. **Show big**
teeb QR-koodi üle terve ekraani, mis on mugav, kui liitub mitu inimest.

Kood on iga kord uus, seega ära kirjuta seda järgmiseks korraks üles — välja
arvatud siis, kui puldis on Settings → Phones & QR code all määratud **Permanent room
code**. Siis on kood iga nädal sama ja QR-koodi saab välja printida.

## Liitumine

**Kõige kiirem viis:** suuna telefoni kaamera puldi Live-vaates oleva
**QR-koodi** peale. Nii avaneb leht koos juba sisestatud koodiga — sul tuleb
ainult keel valida ja vajutada **Alusta kuulamist**.

Või käsitsi:

1. Ava telefonis kuulajaleht (`/listen` selle paigalduse aadressil)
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

Lehel ei ole enam eraldi testipaneeli — leht on ainult see, mida koguduseliige
näeb. Iga alltoodud test taandub ühele küsimusele: **kas heli jäi mängima?**
Pane kirja, mida kuulsid ja umbes millal, ning kui midagi jäi vait, mida leht
sel hetkel näitas: liitumise ajal olekurida, ühendatuna ülemine silt
(`Ühendatud`, `Heli puudub`, `Taasühendan`, `Ühendus katkes`).

### 1. Kas heli jääb mängima, kui telefon lukustub? (2 minutit)

Kõige tähtsam test. Jutlus on pikk ja inimesed panevad telefoni tasku.

1. Liitu, lülita heli sisse ja veendu, et kuuled tõlget.
2. **Lukusta telefon.** Jäta kõrvaklapid kõrva ja kuula edasi vähemalt 30
   sekundit. Keegi peaks kogu selle aja sülearvutisse rääkima.
3. Ava lukk ja mine lehele tagasi. Silt peaks endiselt näitama `Ühendatud`.

Kui heli mängis kogu lukus oldud aja katkematult, on test õnnestunud. Kui heli
jäi ekraani lukustumisel vait või katkes ja tuli tagasi, on test ebaõnnestunud —
ja see on meile kasulik, seega anna teada mõlemal juhul ning märgi, umbes kui
kaua pärast lukustamist heli katkes.

### 2. Kas see peab vastu terve teenistuse? (40 minutit, taustal)

Sama mis eelmine, ainult palju pikem. Liitu, lukusta telefon, pane see kuhugi
ära ja tegele 40 minutit millegi muuga, siis tule tagasi. Kas heli mängib veel
ja kas silt näitab endiselt `Ühendatud`?

Keegi ei pea 40 minutit rääkima — jäta pult tööle ja lase ruumis vaikus olla. Me
testime, kas telefon püsib ühenduses, mitte seda, mida see kuuleb. Kui silt
näitab vaikuse ajal `Heli puudub`, märgi see üles, aga päris küsimus on, kas heli
tuleb tagasi: ütle tagasi tulles sülearvutisse mõni sõna ja veendu, et kuuled
neid. Lõpuks pane pult kinni: töötav pult kulutab kogu selle aja tasulist
tõlkekrediiti.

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
- Kas sa **kuulsid** heli ja kas see **jäi mängima** terve testi ajaks
- Kui heli katkes: umbes **millal**, mida sa vahetult enne tegid ja mida leht
  näitas (olekurida või ülemine silt)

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
  teada anda; kõige tähtsam on siin telefoni mudel ja süsteemi versioon.
- **Töötas ja jäi siis vait** — märgi umbkaudu, millal see juhtus ja mida sa
  vahetult enne tegid (lukustasid telefoni, vahetasid rakendust, tuli kõne).
