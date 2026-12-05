# Tõlkeheli kvaliteet — mis oli valesti ja mis sai parandatud

> Kirjutatud operaatorile, 14.08.2026. Rakenduse enda nupu- ja seadenimed on teadlikult
> inglise keeles, sest liides ise on inglise keeles.

## Mida sa kuulsid

Sa andsid teada, et tõlkeheli kõlab kohati kehvasti — nagu „8-bitine" või
üleliia kokku pakitud. Kuulasid otse puldist, mitte juhtmevaba vastuvõtja
kaudu.

Sul on õigus, ja see ei olnud kõrvatunnetus. Viga on üles leitud, ära mõõdetud
ja parandatud.

## Mis tegelikult juhtus

Gemini mootor saadab heli **24 kHz** sämplisagedusega. Sinu heliliides töötab
48 kHz-l. Kusagil vahel peab keegi selle teisenduse ära tegema.

Seni tegi seda brauser ise — ja tegi seda kõige lihtsamal võimalikul viisil:
**lineaarse interpolatsiooniga**, iga umbes 250 ms pikkuse ploki eraldi ja
ilma et üks plokk teisest midagi teaks. Sellest tuli kaks kuuldavat probleemi.

**1. Peegelkoopiad kõrges registris.** Kui 24 kHz heli tõsta 48 kHz-le, tekivad
igast sagedusest peegelkoopiad — need tuleb välja filtreerida. Lineaarne
interpolatsioon summutab neid väga halvasti. Praktikas tähendas see, et iga
sisisev häälik (s, š, z) sai endast kõrgemas registris peaaegu sama valju
peegelpildi. Just see kõlabki krobelise, „digitaalse" servana.

**2. Klõps iga ploki piiril.** Kuna iga plokk teisendati eraldi, ei läinud
plokkide otsad kokku. Mõõtsin ära, et heli hüppas ühe sämpli jooksul kaks korda
rohkem, kui signaal ise füüsiliselt jõuab muutuda — see on päris katkestus, mitte
ümardusviga. Gemini saadab umbes neli plokki sekundis, seega oli seal ka nõrk
korrapärane tiksumine hääle all.

## Mõõtmistulemused

Ajasin sama signaali läbi vana ja uue teekonna. Tabelis on peegelkoopia tugevus
võrreldes päris heliga — mida madalam number, seda parem:

| Algne sagedus | Peegelkoopia tekib | Vana | Uus |
|---|---|---|---|
| 4 kHz | 20 kHz | −22,9 dB | −97,3 dB |
| 6 kHz | 18 kHz | −15,3 dB | −92,0 dB |
| 8 kHz | 16 kHz | **−9,5 dB** | −81,4 dB |
| 10 kHz | 14 kHz | **−4,6 dB** | −69,9 dB |

−9,5 dB tähendab, et peegelkoopia oli umbes kolmandik algse heli tugevusest.
−4,6 dB on juba ligi kuuskümmend protsenti. Seda ei ole vaja hea kõrvaga
otsida — see on lihtsalt kuulda.

Uued numbrid jäävad kõik kõne alla nii sügavale, et neid ei ole enam võimalik
eristada.

## Miks see ainult kohati kuulda oli

See on kõige olulisem osa, ja seletab su „kohati" ära.

Viga tekkis ainult siis, kui heli läks läbi **kanalisuunaja** — see osa
programmist, mis saadab iga keele kindlale väljundkanalile. Suunaja lülitub
sisse siis, kui:

- feedile on valitud kindel kanal (nt `Channel 1 (mono)`), **või**
- töötab korraga mitu keelt, **või**
- on sisse lülitatud **Listeners on their phones**.

Kui Gemini mängis `Whole device` peale ja telefonikuulajad olid väljas, käis heli
mootori enda 24 kHz väljundist ja kõlas puhtalt.

Kaks asja, mis siit järelduvad ja mida tasub teada:

- **Azure't see kunagi ei puudutanud.** Azure saadab heli WAV-ina ja brauser
  teisendab selle korralikult juba sisselugemisel.
- **Telefonikuulajate sisselülitamine halvendas vaikselt ka saali heli**, sest
  see lülitas suunaja sisse. Seda ei olnud kuidagi näha ega kirjas.

## Mis sai parandatud

Teisendus tehakse nüüd programmi sees korraliku filtriga ära, enne kui heli
brauserile antakse. Brauseril ei ole enam midagi teisendada.

Filter hoiab olekut plokkide vahel meeles, seega plokkide otsad lähevad täpselt
kokku ja klõpsu enam ei ole. Heli tugevus jääb täpselt samaks — filter on
seadistatud nii, et see ei saa taset muuta.

Sinu heliliidese jaoks ei muutu midagi: kanalite valik, kanalite arv ja
väljundseadme valik käivad täpselt nagu enne. Puudutasin ainult heli sisu, mitte
seda, kuhu see läheb.

## Mis jääb praegu alles

Ausalt, et sa teaksid, mida veel oodata võib:

- **Azure hääl on tuhmim kui Gemini oma.** Azure tõlketeenus annab häält umbes
  16 kHz-ga, mis tähendab, et kõrgemat poolt lihtsalt ei ole — kõlab natuke nagu
  telefonikõne. See ei ole viga meie pool: kasutatav teek ei võimalda seda
  praegu üldse küsida. Kui see teenistustel segama hakkab, saab selle ümber
  ehitada, aga see on juba omaette töö.
- **Telefonis kuulamine on eraldi teema.** Telefonile saadetav heli pakitakse
  kokku ja selle kvaliteet sõltub wifi olukorrast. Seda me veel häälestanud ei
  ole. Kui keegi telefonis kuulamise kohta kurdab, on see teine probleem kui
  see, mille sa üles andsid.

## Mida palun kontrolli

1. Kuula pärast uuenduse paigaldamist uuesti **otse puldist**, Gemini mootoriga
   ja sama kanalivalikuga nagu varem.
2. Kui midagi on ikka valesti, kirjuta palun kaasa: **milline mootor** töötas
   (Gemini, Azure või OpenAI), **milline väljundkanal** oli valitud ja kas
   **Listeners on their phones** oli sees või väljas.

Need kolm asja määravad ära, millise koodi teekonna heli läbib, seega ütlevad
nad meile kohe, kust otsida.
