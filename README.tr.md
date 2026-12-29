[English](README.md) | **Türkçe**

# ai-wa-api — Yerel WhatsApp Yapay Zekâ Asistanı

![ai-wa-api yönetim paneli, Durum sekmesi](docs/admin-status.png)

WhatsApp ile yerel bir dil modeli arasında köprü kuran, önce yerelde çalışan bir araç.
[Baileys](https://github.com/WhiskeySockets/Baileys) ile WhatsApp hesabına bağlanır ve mesajları yerel, OpenAI uyumlu sunucuya ([llama.cpp](https://github.com/ggml-org/llama.cpp) `llama-server`) gönderir.
Bulut yapay zekâ servisi gerekmez. Mesajlar, bellek dosyaları ve modeller bilgisayarında kalır.

Bot, gelen her WhatsApp mesajını okur; nokta (`.`) ile başlayan mesajları yerel modele gönderir ve gelen mesajı alıntılayarak cevap yazar.
Varsayılan komutlar ve araçlar Türkçedir; kişiliği ve üslubu `config.json` içinden değiştirebilirsin.

## Özellikler

- **Kendi bilgisayarında sohbet**: izin verilen sohbetlerde `.` ile başlayan mesajlara cevap verir; görselleri indirip görüntü destekli modele gönderir.
- **Üç mod**:
  - **Self chat** ("Kendine mesaj gönder"): hesap sahibi asistanla konuşur; bilgisayar araçlarına tam erişim vardır (`enablePcTools` açıkken).
  - **İki kişili OP sohbeti** (örneğin sevgilinin sohbeti): hem hesap sahibi kendi telefonundan hem de OP kişi yazabilir. Model ikisini karıştırmasın diye her mesaj `[Sahip]` veya `[OP]` etiketiyle gönderilir. Bilgisayar araçları yalnızca hesap sahibinin kendi mesajlarında çalışır ve `enablePcTools: true` ister.
  - **Normal kişiler**: asistan, hesap sahibinin asistanı olarak cevap verir; onun yerine geçmez.
- **Araçlar**:
  - `web_search`: hava durumu (Open-Meteo), haberler ve web sonuçları (Bing RSS, Google News RSS, Wikipedia). API anahtarı gerekmez.
    Başarılı sorgular için bellekte en fazla 128 kayıt tutulur. Haberler 30 saniye, genel aramalar 60 saniye, hava durumu 2 dakika ve konumlar 1 saat boyunca yeniden kullanılır. Başarısız veya boş sonuçlar bir sonraki istekte tekrar denenir.
  - `recall_memory`: tüm sohbet arşivinde eski detayları arar. OP sohbetinde kullanılır.
  - `pc_run` ve `pc_screenshot` (yalnızca Windows, yalnızca hesap sahibi, **varsayılan olarak kapalı**): PowerShell komutu çalıştırır ve ekran görüntüsü alır; ekran görüntüsü WhatsApp'a fotoğraf olarak gider. Açmak için `config.json` içinde `enablePcTools: true` yap.
- **SQLite hafızası** her sohbetin son mesajlarını, arşivini ve OP özetini saklar. FTS5 dizini Türkçe kelimeleri arar.
- **Semantik hafıza** farklı kelimelerle anlatılan benzer konuları yerel bir modelle bulur. [Tek seferlik kurulumu](#yerel-semantik-hafıza) tamamladığında OP sohbetinde ve panelde kullanabilirsin.
- **Otomatik yedekler** varsayılan olarak her 24 saatte bir alınır. Panelden son yedi SQLite kopyasını görebilirsin.
- **KV önbelleği**: bot llama.cpp slot durumunu kaydeder ve geri yükler; böylece sistem promptu ve geçmiş her mesajda baştan işlenmez.
- **Tekrarı önleme**: bot son cevaplarını kontrol eder ve tekrarlanan cevabı bir kez daha yazdırır.
- **Sohbet komutları**: `.yardim`, `.durum` ve `.hafiza sil` (yalnızca sahip, onay ister).
- **Yerel yönetim paneli** ile performansı izle, arşivde ara ve model profilleri arasında geçiş yap. Panel varsayılan olarak kapalıdır ve `adminToken` ister.
- **Sohbet başına kuyruk ve birleştirme**: her sohbetin kendi kuyruğu vardır; bir sohbetteki yavaş cevap ya da mesaj yığılması diğer sohbetlerdeki komutları ve mesaj işlemeyi bekletmez. Aynı sohbette aynı kişinin art arda gönderdiği düz metin mesajları kısa bir beklemeden sonra tek cevapta birleştirilir (`mergeDelayMs`, varsayılan 350 ms). llama-server tek slotla (`-np 1`) çalışırken model cevapları yine sırayla üretilir. Her LLM isteğinin bir zaman aşımı vardır (`llmTimeoutMs`, varsayılan 240000 ms); süre dolunca bot yedek cevabı gönderir ve kuyruk çalışmaya devam eder.

## Gereksinimler

- **Node.js 20 veya üzeri**. Windows için Node.js 24 LTS x64 önerilir. `better-sqlite3` için hazır paket bulunamazsa kurulum Python ve Visual Studio C++ derleme araçlarını gerektirir.
- OpenAI uyumlu `/v1/chat/completions` uç noktası olan **llama.cpp `llama-server`**.
  - **Araç çağırmayı** destekleyen bir sohbet modeli ve görseller için uyumlu bir **mmproj** dosyası kullan.
  - Örnek ayar `gemma-4-26B-A4B-it-uncensored-Q4_K_M.gguf` ve `mmproj-gemma-4-26B-A4B-it-Q8_0.gguf` modelini kullanır; takma adı `gemma4-26b`.
  - Araç destekleyen her model çalışır; `model`, `serverUrl` ve başlatma betiğini buna göre güncelle.
- `pc_run` ve `pc_screenshot` için **Windows 10/11**. Diğer özellikler Linux ve macOS'ta da çalışır.
- Bot için bir **WhatsApp hesabı**. Kendi numaranı kullanabilirsin (o zaman testler self chat'te yapılır) ya da ayrı bir numara kullanabilirsin.

## Kurulum

### 1. Kodu al ve bağımlılıkları kur

Mevcut bir botu güncelliyorsan [SQLite geçişi ve yedekleme](#sqlite-geçişi-ve-yedekleme) bölümüne geç. Yeni kurulumda SQLite ve model profillerini içeren dalı indir.

```bash
git clone --branch codex/semantic-memory https://github.com/tr1ckyv2/ai-wa-api.git
cd ai-wa-api
npm ci
```

### 2. llama-server'ı kur ve başlat

1. llama.cpp'yi `llama-server` ile indir veya derle.
2. Araç destekleyen bir GGUF modelini ve görüntü için mmproj dosyasını bir klasöre indir, örneğin `C:\LocalAI\models`. GGUF dosyasını paralel parçalarla indirmek için `download-model.sh` kullanabilirsin:

   ```bash
   bash download-model.sh "<gguf-url>" "/c/LocalAI/models/model.gguf" 8
   ```

3. Sunucuyu başlat. Örnek komut:

   ```bash
   llama-server -m C:\LocalAI\models\gemma-4-26B-A4B-it-uncensored-Q4_K_M.gguf ^
     --mmproj C:\LocalAI\models\mmproj-gemma-4-26B-A4B-it-Q8_0.gguf ^
     --alias gemma4-26b -t 6 -c 16384 -b 1024 -ub 512 -np 1 -fa on ^
     -ctk q8_0 -ctv q8_0 --jinja --host 127.0.0.1 --port 8080 ^
     --slot-save-path C:\LocalAI\llama.cpp\slot-cache
   ```

   - `-t` CPU iş parçacığı sayısıdır. CPU çekirdek sayına göre ayarla (örneğin `6` ya da `8`). GPU varsa `-ngl 99` ekle (ya da VRAM'ine sığan katman sayısını yaz).
   - `--jinja` araç çağırmalı sohbet şablonunu açar. Açık kalsın.
   - Görseller için `--mmproj` gerekir. Modelin görüntü desteği yoksa bu satırı çıkar.
   - `--slot-save-path`, `config.json` içindeki `slotDir` ile aynı klasörü göstermelidir.
   - `-np 1` tek paralel istek yuvası demektir. `1` olarak kalsın.
   - Sunucuyu kontrol et: `http://127.0.0.1:8080/health` adresini tarayıcıda aç ya da `curl http://127.0.0.1:8080/health` çalıştır. Yanıt gelmeli.
4. Windows'ta `start-llama.cmd` içindeki yolları düzenleyip çalıştırabilirsin. `start-llama-hidden.vbs` sunucuyu konsol penceresi olmadan başlatır.

### 3. Ayar dosyanı oluştur

İki örnek ayar var: Türkçe promptlar için `config.example.json`, İngilizce promptlar ve tam İngilizce `texts` bloğu için `config.example.en.json`. Birini seç, `config.json` olarak kopyala ve düzenle:

```bash
copy config.example.json config.json
# İngilizce promptlar için:
copy config.example.en.json config.json
```

| Alan | Anlamı |
| --- | --- |
| `model` | llama-server'a gönderilen model takma adı (`--alias`). |
| `serverUrl` | llama-server adresi, varsayılan `http://127.0.0.1:8080`. |
| `slotDir` | Kaydedilen llama.cpp slot dosyalarının klasörü. `--slot-save-path` ile aynı olmalı. |
| `owner.name` | Senin adın. İlk kelime mesaj etiketi olarak kullanılır; örneğin `Alex` ise `[Alex]: ...` olur. |
| `owner.profileFile` | Seninle ilgili bilgilerin olduğu metin dosyası; sistem promptuna eklenir. `owner-profile.example.txt` dosyasını `owner-profile.txt` olarak kopyala ve düzenle. |
| `owner.about` | Seninle ilgili ek bilgiler, düz metin olarak. Profil dosyası boşsa ya da yoksa kullanılır. |
| `opContactName` | OP kişinin görünen adı ve mesaj etiketi; örneğin `Jordan` ise `[Jordan]: ...` olur. |
| `contacts` | Telefon ID'leri ve ilişki etiketleri (örneğin `"905000000001": "sevgilisi"`). |
| `allowedIds` | Botun cevap verdiği telefon ID'leri. OP kişinin telefon numarasını buraya yaz. |
| `opIds` | OP (tam) yetkisi olan telefon ID'leri. OP kişinin telefon numarasını buraya yaz. |
| `opChatIds` | İki kişili OP sohbetinin sohbet ID'leri. Bu kişinin hem telefon numarasını (PN) hem de LID'sini kullan; çünkü WhatsApp mesajı ikisinden biriyle gönderebilir. Eski `semaChatIds` anahtarı da kabul edilir. |
| `systemPrompt` | Normal kişiler için sistem promptu. |
| `opSystemPrompt` | İki kişili OP sohbeti için sistem promptu. Kimin `[Sahip]`, kimin `[OP]` olarak yazdığını anlatır. |
| `selfSystemPrompt` | Self chat için sistem promptu (sen asistanına yazıyorsun). |
| `opTurnNote` | OP kişinin her mesajına eklenen isteğe bağlı not. Varsayılan not için `""` bırak (veya `texts.defaultOpTurnNote` yaz). Bu kişi için kişilik veya üslup ayarlamakta kullanılır. |
| `texts` | İsteğe bağlı. Araç açıklamaları ve araç sonuç mesajları (`tools`), log satırları (`logs`), yedek cevaplar (`replies`, `replies.pcNotAvailable` dahil), sistem promptuna eklenen satırlar (`system`), `recallBlock`, özet promptu (`summaryPrompt`, `summaryOldBlock`), `defaultOpTurnNote`, `repeatRetry` ve `pcTagRetry`. Yazılmayan anahtarlar Türkçe varsayılanları kullanır. `config.example.en.json` tam bir İngilizce `texts` nesnesi içerir. |
| `enablePcTools` | `pc_run` ve `pc_screenshot` araçlarını açmak için `true` yap (varsayılan kapalı). Yine yalnızca sahibin kendi mesajlarında çalışırlar. |
| `replyInGroups` | Gruplarda cevap vermek için `true` yap (varsayılan kapalı). |
| `replyToSelfChat` | Self chat'te kendi `.` mesajlarına cevap vermek için `true` kalsın. |
| `maxHistoryMessages` | Normal sohbetlerde tutulan son mesaj sayısı (varsayılan 8). |
| `opMaxHistoryMessages` | OP sohbetinde tutulan son mesaj sayısı (varsayılan 20). |
| `opTrimBatch` / `opSummaryBatch` | OP geçmişi toplu olarak kırpılır ve bu kadar mesaj çıkarıldıktan sonra özetlenir. |
| `maxReplyTokens` | Normal cevap için en fazla token (varsayılan 120). OP sohbetinde sahibin turları 400 token ve en fazla 8 araç turu kullanabilir. |
| `mergeDelayMs` | Aynı göndericinin mesajlarını birleştirme süresi (varsayılan 350 ms). `0` birleştirmeyi kapatır. Seri mesajlarda ilk mesajdan itibaren en fazla bu sürenin üç katı beklenir. |
| `slotIdleMs` | Son model yanıtından sonra önbellek bakımı için beklenecek süre (varsayılan 2000 ms). `0` bakımı hemen sıraya alır. |
| `llmTimeoutMs` | Bir LLM isteği için zaman aşımı (ms, varsayılan 240000 = 4 dakika). Süre dolunca bot yedek cevabı gönderir. |
| `semanticMemory` | Model kuruluysa yerel aramayı açar (varsayılan `true`). `false` dizinlemeyi ve anlam aramasını durdurur. |
| `backupIntervalHours` | Otomatik yedekler arasındaki saat sayısı (1–168, varsayılan 24). `0` yalnızca elle yedeklemeye izin verir. |
| `backupKeep` | Otomatik ve elle alınan yedeklerden saklanacak toplam kopya sayısı (1–90, varsayılan 7). |
| `streamMetrics` | İlk tokenı ölçmek için yanıt akışını kullanır (varsayılan `true`). Uyumlu olmayan sunucularda `false` yap. |
| `adminEnabled` | İsteğe bağlı yönetim arayüzünü başlatmak için `true` yap (varsayılan kapalı). `adminHost` (varsayılan `127.0.0.1`) üzerinde dinler ve `adminToken` ister. |
| `adminHost` | Yönetim arayüzünün dinleyeceği IPv4 adresi (varsayılan `127.0.0.1`). Uzaktan erişim gerçekten gerekiyorsa bir LAN adresi kullan. |
| `adminPort` | Yönetim arayüzünün `adminHost` üzerindeki portu (varsayılan 8787). |
| `adminToken` | Yönetim arayüzü tokenı. Uzun ve rastgele bir değer kullan, gizli tut. Boşsa arayüz başlamaz. |
| `ftpEnabled` | İsteğe bağlı FTP sunucusunu kapatmak için `false` yap. `ftpPassword` doluysa yönetim arayüzüyle birlikte başlar (varsayılan `true`). |
| `ftpHost` | FTP dinleme adresi (varsayılan `0.0.0.0`). |
| `ftpPort` | FTP portu (varsayılan 2121). |
| `ftpUser` | FTP kullanıcı adı (varsayılan `admin`). |
| `ftpPassword` | FTP şifresi. Kapalı kalsın istersen boş bırak. `adminToken` değerinden farklı bir değer kullan. |
| `ftpTls` | FTP için TLS sertifikası kullanmak için `true` yap (varsayılan `true`). Sertifika hazırlanamazsa FTP TLS olmadan çalışır. |
| `ftpRequireTls` | TLS varsa FTP bağlantılarında TLS istemek için `true` yap (varsayılan `true`). |

Hesap sahibinin adını veya `opContactName` değerini değiştirince `opSystemPrompt` içindeki etiketleri de güncelle (`[SahipAdi]` / `[OpAdi]`).
Örnek ayar `Alex` ve `Jordan` isimlerini kullanır.
Kısa yol: `npm run setup` komutu `config.json` dosyasını soru-cevap sihirbazıyla oluşturur (bkz. [Kurulum sihirbazı ve tanılama](#kurulum-sihirbazı-ve-tanılama)).

### 4. WhatsApp sohbet ID'lerini bul

WhatsApp bir kişi için iki ID kullanır:

- **Telefon numarası (PN)**: ülke kodu ve numara, sadece rakam, `+` yok. Örnek: `905551112233`.
- **LID**: WhatsApp'ın yeni sohbetlerde kullandığı sayısal ID. Telefon numarasından farklıdır.

Bulma adımları:

1. Telefon numarasını `allowedIds` ve `contacts` listelerine ekle.
2. Botu başlat (sonraki adım) ve o kişinin telefonundan `.test` gönder.
3. `bot.log` dosyasına bak. Mesaj log satırını görürsün (`texts.logs.message`; varsayılan Türkçe metin aşağıda):

   ```text
   Mesaj: Name (905551112233, 123456789012345) -> test
   ```

   İlk değer telefon numarası, ikinci değer varsa LID'dir. Özel ya da İngilizce `texts.logs.message` ile satır o şekilde yazılır; ID değerleri aynı kalır.
4. OP sohbeti için iki ID'yi de `opChatIds` listesine ekle. Telefon numarasını `opIds` ve `allowedIds` listelerine de ekle.

Self chat için ID gerekmez. Bot bunu kendi hesabından anlar (kendi sohbetindeki `fromMe` mesajları).

### 5. Botu başlat

```bash
node index.js
```

ya da `npm start` ya da Windows'ta `start-bot.cmd`. Windows'ta `start-bot-hidden.vbs` botu arka planda çalıştırır.

İlk açılışta:

1. Terminalde bir QR kodu çıkar ve `qr.png` dosyasına kaydedilir.
2. Telefonunda **WhatsApp → Bağlı cihazlar → Cihaz bağla** yolunu aç ve QR kodunu tara.
3. Bağlanınca logda bağlantı satırı görünür (`texts.logs.connected`; varsayılan `WhatsApp baglandi. Hesap: ...`).
4. Bot açılışta modeli ısıtır; böylece ilk cevap daha hızlı gelir. CPU'da bu biraz sürebilir. `bot.log` içinde ısınma satırına bak (`texts.logs.warmupDone`; varsayılan `Model isindi`).

Log metinleri `config.json` içindeki `texts.logs` bölümünden gelir ve varsayılanları Türkçedir. `config.example.en.json` (ya da kendi `texts` ayarın) ile bu satırlar İngilizce veya senin yazdığın şekilde görünür.

### 6. Test et

- WhatsApp'ta **Kendine mesaj gönder** sohbetini aç ve `.merhaba` yaz. Bot cevap vermeli ve mesajını alıntılamalı.
- Web aracını denemek için `.hava durumu` yaz.
- Görüntü modelini denemek için `.` ile başlayan açıklamayla bir fotoğraf gönder.
- İzinli bir kişiden `.naber` yaz.
- OP sohbetinde hem OP kişi hem de sen (kendi telefonundan) yazabilirsin. Bot son yazan kişiye cevap verir: `[Sahip]:` sahip modu (bilgisayar araçları açık), `[OP]:` OP kişi kişiliği (bilgisayar araçları kapalı) alır. Model OP kişinin mesajında satır içi `<pc_screenshot />` etiketi yazarsa bot etiketsiz yeniden yazmasını ister; etiket yine gelirse `texts.replies.pcNotAvailable` metnini kullanır.

## Kurulum sihirbazı ve tanılama

`config.json` dosyasını kısa bir soru-cevap sihirbazıyla (`setup.js`) oluşturabilirsin:

```bash
npm run setup
```

Sihirbaz prompt dilini, model takma adını, llama-server adresini, slot klasörünü, senin adını, OP kişinin adını, telefon numarasını ve LID'sini, diğer izinli numaraları ve bilgisayar araçlarının açık olup olmayacağını sorar. Örnek ayarı cevaplarınla doldurur, promptlardaki sahip ve OP adlarını günceller ve yeni dosyayı yazmadan önce eski ayarı `config.json.bak` olarak saklar. Sihirbazdan sonra `config.json` içindeki promptlara göz at.

Kurulumunu kontrol etmek için:

```bash
npm run doctor
```

Tanılama `OK`, `WARN` ve `FAIL` satırları yazar; bir kontrol başarısızsa çıkış kodu 1 olur. Kontroller:

- Node.js sürümü, bağımlılıklar, SQLite ve FTS5 desteği. Veritabanı varsa seçili model profili ve arama dizini de kontrol edilir.
- `config.json`: geçerli JSON, zorunlu alanlar, promptlar, boş izin listeleri, `opIds` listesinin `allowedIds` içinde olması, `opChatIds` ve bilgisayar araçları durumu.
- Yönetim arayüzü: `adminEnabled` `true` iken `adminToken` boş değil mi, `adminPort` geçerli mi (1-65535, varsayılan 8787) ve panel `http://127.0.0.1:<port>` adresinde yanıt veriyor mu bakar. Kapalıyken panelin kapalı olduğunu yazar.
- llama-server: `/health`, `/v1/models` içindeki model takma adı ve `/props` (veya `--model <yol>`) ile model dosyası yolu.
- WhatsApp oturumu: `auth/creds.json` var mı, geçerli JSON mu ve eşleştirilmiş mi.

Başka bir ayar dosyasını kontrol etmek için `node doctor.js --config <dosya>`, doğrudan bir model dosyasını kontrol etmek için `node doctor.js --model <yol>` kullan.

## CPU performansı ve ölçüm

Eski `config.json` ayarları korunur. Önceki bekleme süresini kısaltmak için `"mergeDelayMs": 1500` değerini `350` yapıp botu yeniden başlat. Normal sohbetlerde son mesajlar sınırı aşılınca mümkünse iki soru-cevap çifti birden çıkarılır. Tam geçmiş `memory.sqlite` içinde kalır.

Bot yanıtı göndermek için slot kaydını beklemez. Boşta kaldığında gerekirse sonraki istemi hazırlar ve son slotu kaydeder. Yeni bir istek arka plandaki model çalışmasını iptal eder. Yarım bir önbellek kaydedilmez. Sohbet değişirken henüz kaydedilmemiş aktif slot diske yazılır. Zorla kapatmada son KV kaydı eksik kalırsa model geçmişi yeniden işler.

Bot son 2048 kabul edilen mesajın kimliğini bellekte tutar. Aynı bildirim tekrar gelirse ikinci bir cevap üretmez. Farklı mesaj kimliklerine sahip aynı metinler işlenir. Yönetim paneli günlük dosyasını sondan okuyarak yalnızca son satırları getirir.

**Windows, yalnızca CPU**. Botu ve llama-server'ı durdur. Proje dizininde `npm run optimize` çalıştır. `scripts/optimize.mjs` varsayılan olarak `C:\LocalAI\llama.cpp\llama-bench.exe` ve örnek GGUF dosyasını kullanır. Yollar farklıysa `LLAMA_BENCH` ve `MODEL` ortam değişkenlerini ayarla. CPU ile uyumlu güncel bir llama.cpp derlemesi kullan. i7-4930K, AVX2 gerektiren derlemeleri çalıştıramaz.

Komut 4, 5, 6, 8 ve 12 iş parçacığını işlemci sınırları içinde üçer kez dener. Üretim iş parçacıkları `-C` maskesindeki çekirdeklerle sınırlıdır (varsayılan `0x555`: altı fiziksel çekirdek); istem iş parçacıkları toplu iş maskesiyle sınırlıdır (`-Cb 0xFFF`: on iki). Başka bir işlemci düzeni için `CPU_MASK` ve `BATCH_CPU_MASK` değişkenlerini ayarla. Komut istem işleme ve üretim için ayrı sonuçları seçer, ardından `-b` ve `-ub` değerlerini karşılaştırır. Sonuçlar iki maske ile birlikte yerel `llama-cpu.json` dosyasına yazılır. `start-llama.cmd` ve `start-llama-hidden.vbs` eşleşen profili sonraki açılışta, dosya yoksa aynı varsayılanları kullanır. Profil `-ngl 0` ayarını uygular. GPU'ya veya eski ayarlara dönmek için dosyayı yeniden adlandır. Model, 16384 bağlam uzunluğu ve tek slot ayarı korunur.

Yönetim panelinin Durum sekmesi ve `bot.log` içindeki `[perf]` satırı son model yanıtını gösterir. `totalMs` ilk mesajdan WhatsApp gönderim işlemi bitene kadar geçen süredir. `queueMs` yalnızca ortak model kuyruğunu, `slotMs` slot bekleme ve değiştirmeyi ölçer. `promptMs`, `predictedMs`, `tokensPerSecond` ve `cachedTokens` sunucunun bildirdiği tüm model turlarını kapsar. Eksik değerler panelde çizgiyle gösterilir. Gerçek kazancı görmek için aynı sohbeti ısınmadan sonra aynı istemlerle karşılaştır.

## Yerel semantik hafıza

Proje dizininde `npm ci` sonrasında bir kez `npm run setup:semantic` çalıştır. `scripts/setup-semantic.mjs`, `curl` ile [çok dilli MiniLM](https://huggingface.co/Xenova/paraphrase-multilingual-MiniLM-L12-v2) modelini ve sözcük ayrıştırıcısını indirip dosya özetlerini doğrular. Windows 11’de `curl.exe` hazır gelir. İndirme yaklaşık 130 MiB tutar. Botu yeniden başlat. Bundan sonra anlam araması internete bağlanmadan çalışır.

**Hafıza → Anlam** bölümünde “Arabamı nereye park ettim?” diye ara. Örneğin “Otomobili apartmanın önüne bıraktım” kaydını bulabilirsin. En fazla 40 sonuç benzerlik puanına göre sıralanır. Puan bir olasılık değildir. Birebir kelime araması ve eski mesajlara sayfa sayfa ulaşmak için **Kelime** seçeneğini kullan.

`semantic-worker.js` arşivi en yeni mesajlardan başlayarak ayrı bir CPU iş parçacığında dizinler. Panel kalan mesaj sayısını gösterir. Uzun mesajların ilk 128 tokenı kullanılır. İlk dizinleme büyük arşivlerde uzun sürebilir. İşlem yeniden başlatıldığında kaldığı yerden devam eder. Dizin `memory.sqlite` içindedir ve sohbet silindiğinde ilgili vektörler de silinir.

`semantic.js` OP sohbetindeki hatırlama isteğinde yalnızca aynı sohbetin sonuçlarını kelime aramasıyla birleştirir. Otomatik hatırlama, son mesaj penceresini ve basit selamlaşmaları atlar. Model eksikse veya anlam araması 350 ms içinde bitmezse bot kelime aramasıyla devam eder.

## SQLite geçişi ve yedekleme

Botu durdur. `config.json`, `memory.json`, `arsiv.json`, `hafiza-ozet-*.txt` ve `hafiza-bekleyen-*.json` dosyalarından mevcut olanları güvenli bir klasöre **kopyala**. Botun aktarım için asıl dosyalara ihtiyacı var. Mevcut proje klasöründe şu komutları çalıştır.

```powershell
git fetch origin
git switch codex/semantic-memory
git pull --ff-only origin codex/semantic-memory
npm ci
npm start
```

İlk açılışta `memory-store.js` sohbet geçmişini, özetleri ve özet bekleyen mesajları tek işlemde `memory.sqlite` içine aktarır. Büyük arşivlerde ilk dizinleme zaman alabilir. Geçersiz kayıtta işlem geri alınır. Hata mesajında belirtilen dosyayı düzeltip tekrar başlat.

**Geçişi doğrula.** Bot ve llama-server çalışırken ikinci bir terminalde proje klasöründen `npm run doctor` çalıştır. WhatsApp’ta `.durum` ile sohbetin arşiv sayısını kontrol et. [Yönetim paneli](#yönetim-arayüzü-opsiyonel) açıksa **Hafıza** sekmesinde eski bir mesajı ara.

**Eski dosyaları koru.** Başarılı geçişten sonra bot yeni mesajları yalnızca SQLite’a yazar. Önceki sürüme dönersen bu mesajlar eski JSON dosyalarında görünmez. `.hafiza sil` ve paneldeki silme işlemi eski dosyaları veya günlükleri temizlemez. Geçişi doğruladıktan sonra eski hafıza dosyalarını proje klasöründen güvenli bir yere taşı. Dosyalar yerindeyken veritabanını silersen bot sonraki açılışta eski mesajları yeniden aktarır.

**Yeni yedek almak için** botu durdur. `memory.sqlite` ile varsa `memory.sqlite-wal` ve `memory.sqlite-shm` dosyalarını birlikte kopyala. Bunlar özel mesajları düz metin olarak içerir.

**Arama ve yazma sürelerini ölçmek için** `npm run bench:memory` çalıştır. `scripts/bench-memory.mjs` geçici bir klasöre 100 bin örnek mesaj aktarır ve gerçek arşive dokunmaz. Her işlem için 51 ölçümün medyanını ve 95. yüzdelik değerini (`p95`) milisaniye olarak gösterir. Modelin üretim hızını görmek için [CPU performansı ve ölçüm](#cpu-performansı-ve-ölçüm) bölümüne bak.

### Otomatik yedekleme ve geri yükleme

`backups.js` bot açıldığında yedek yoksa veya zamanı geldiyse ilk kopyayı alır. Bot çalıştığı sürece zamanlama devam eder. **Yedekler → Şimdi yedekle** ile ek kopya alabilirsin. Her başarılı yedek süreyi yeniden başlatır. SQLite kontrolünden geçen yeni kopya hazır olduğunda saklama sınırını aşan en eski kopyalar silinir. Başarısız otomatik yedekler beş dakika sonra yeniden denenir.

`backups/` klasöründeki şifrelenmemiş dosyalar özel mesajları, özetleri, arama dizinlerini ve model profillerini içerir. `config.json`, WhatsApp oturumu, GGUF ve KV dosyaları ayrı kalır. Sohbeti silmek eski yedekleri etkilemez. Disk arızasına karşı bir kopyayı güvenli bir başka diskte sakla.

1. **Yedekler** sekmesinde istediğin tarih için gösterilen komutu kopyala. Panel kapalıysa `backups/` klasöründeki dosya adına bak.
2. Botu durdur. `memory.sqlite` dosyasını ve varsa `-wal`, `-shm`, `-journal` ek dosyalarını birlikte başka bir klasöre taşı.
3. Proje dizininden `npm run restore -- DOSYA_ADI.sqlite` çalıştır. Yalnızca dosya adını ver. `scripts/restore.mjs` kopyayı doğrular ve mevcut veritabanının üzerine yazmayı reddeder.
4. `npm start` ile botu aç. Son mesajları ve etkin profili doğrula. Yedek tarihinden sonraki değişiklikler önceki adımda taşıdığın dosyalarda kalır.

## Yönetim arayüzü (opsiyonel)

Yönetim arayüzü varsayılan olarak kapalıdır. İsteğe bağlı yerel bir modüldür (`admin.js`); botla yalnızca `adminEnabled` `true` ve `adminToken` boş değilse başlar. Sadece `127.0.0.1` üzerinde dinler; her API isteği token ister.

1. Bir token üret, örneğin:

   ```bash
   node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
   ```

2. Bu alanları `config.json` dosyasına ekle:

   ```json
   "adminEnabled": true,
   "adminPort": 8787,
   "adminToken": "uzun-rastgele-token"
   ```

3. Botu yeniden başlat. Logda `texts.logs.adminReady` satırı görünür (varsayılan: `Yonetim arayuzu hazir: http://127.0.0.1:8787`).
4. Aynı bilgisayarda `http://127.0.0.1:8787` adresini aç ve tokenı gir.

Sağ üstteki dil seçici arayüzü ve API hata mesajlarını Türkçeye çevirir.

- **Durum** sekmesinde son 30 yanıtın süresini, üretim hızını, kuyruğu, SQLite boyutunu ve KV sayaçlarını görebilirsin. RAM isabeti, botun aynı sohbetin slotunu kullanmasıdır. Gerçekte kullanılan token sayısını sunucunun bildirdiği `cachedTokens` gösterir.
- **Sohbetler** sekmesinde mesaj sayıları ve son mesaj görünür. İkinci tıklamayla onayladığında seçili sohbetin geçmişi, arşivi, özeti, bekleyen mesajları ve tüm profillerdeki slot dosyaları silinir.
- **Hafıza** sekmesinde sohbet seçebilir veya tüm arşivde arayabilirsin. **Kelime** modunda en az üç karakterli ilk 16 farklı terim birlikte aranır. Boş sorgu son mesajları gösterir. Her sayfada en fazla 40 kayıt gelir.
- **Yedekler** sekmesinde takvimi, sonraki yedek zamanını ve doğrulanmış dosyaları görebilirsin.
- **Modeller** sekmesinde yerel profil ekle, bağlantıyı kontrol et, modeli değiştir veya etkin profilin KV dosyalarını temizle.
- **Loglar** sekmesi `bot.log` dosyasının son satırlarını gösterir.
- **Terminal** sekmesi aynı Windows bilgisayarda PowerShell veya CMD komutu çalıştırır. Geçerli klasörü, çıkış kodunu ve çıktıyı gösterir; komut zaman aşımına uğrarsa durdurulur (varsayılan 120 saniye). Her komut `texts.logs.terminalRun` ile `bot.log` dosyasına yazılır. **TrustedInstaller yetkisiyle çalıştır** seçeneği onay ister ve komutu sistem dosyası yetkileriyle çalıştırır. Yanlış komut Windows’a zarar verebilir.
- **FTP** sekmesi, bot hesabının okuma ve yazma yetkisiyle tüm yerel diskler için bir dosya gezginidir. Klasörler arasında dolaşabilir, düğmeyle veya sürükleyip bırakarak dosya yükleyebilir, indirebilir, yeniden adlandırabilir, silebilir ve klasör oluşturabilirsin. `.exe`, `.cmd`, `.bat`, `.ps1` ve `.msi` dosyalarını da çalıştırabilirsin; **Yüklenen çalıştırılabilir dosyaları otomatik çalıştır** ve **TrustedInstaller yetkisiyle çalıştır** seçenekleri başlatma biçimini değiştirir. Ayrı FTP sunucusu yukarıdaki `ftp*` ayarlarını kullanır.
- **Ayarlar** sekmesinde `config.json` kaydedildiğinde önceki sürüm `config.json.bak` dosyasına yazılır. Değişiklikleri uygulamak için **Botu yeniden başlat** düğmesine bas ve onayla. systemd veya launchd hizmeti yeniden başlatır. Elle başlattıysan bot aynı komutla yeni bir süreç açar.

API isteklerinde `Authorization: Bearer <token>` kullan. Durumu kontrol etmek için `curl -H "Authorization: Bearer $ADMIN_TOKEN" http://127.0.0.1:8787/api/status` çalıştır. Uzak erişim için SSH tüneli kullan. Token boşsa panel açılmaz ve bot `texts.logs.adminNoToken` kaydı yazar.

### Performans panelini okuma

**Durum** sekmesinde grafik menüsünden yanıt süresini, ilk token süresini veya üretim hızını seç. `performance.js` etkin modelin son 30 yanıtından medyanı (P50) ve 95. yüzdelik değeri (P95) hesaplar. Profil değiştirilince geçmiş temizlenir. CPU ve RAM kullanımı tüm bilgisayara aittir. Bot belleği Node.js sürecinin RAM kullanımını gösterir. Panel dört saniyede bir güncellenir.

`firstTokenMs` son model isteğinin başlangıcından ilk metin parçasına kadar geçen süredir. Araç çağrıları ve önceki turlar toplam süreye dahildir. WhatsApp’a tek tamamlanmış yanıt gönderilir. Akış veya sunucu ölçümü yoksa ilgili değer çizgiyle gösterilir. İstem önbelleği yüzdesi için hem `cache_n` hem `prompt_n` gerekir.

### Model profilleri ve KV önbelleği

1. Kullanacağın modeli llama-server ile başlat. Panel çalışan sunucuya bağlanır. Model dosyasını yükleme ve RAM yönetimi llama-server’a aittir. 32 GB RAM ile tek büyük model çalıştıracaksan yeni modeli başlatmadan önce eski sunucuyu durdur.
2. **Modeller → Profil ekle** bölümünde profil adını ve yerel sunucu adresini gir. Örneğin `http://127.0.0.1:8081` kullan. Adrese `/v1` ekleme. **Modelleri bul** düğmesi `/v1/models` listesini getirir.
3. Takma adı seçip **Profili kaydet** düğmesine bas. Kaydedilen profilde **Kontrol et** ile bağlantıyı doğrula ve **Etkinleştir** düğmesine bas. Geçiş, devam eden yanıt bittikten sonra gerçekleşir. Sunucuya ulaşılamazsa veya takma ad bulunamazsa mevcut seçim korunur.

![Durum sekmesi: yanıt süresi ve KV önbellek sayaçları](docs/models-1-liste.png)
![Modeller sekmesi: etkin config.json profili](docs/models-2-profil.png)
![Etkin profilin bağlantı kontrolü sonucu](docs/models-3-baglanti-testi.png)
![Profil ekleme formu ve Modelleri bul sonuçları](docs/models-4-model-listesi.png)

Bir defada tek profil etkindir. Tüm profiller aynı sohbet geçmişini kullanır. `models.js` seçimi SQLite’a kaydeder. Bot yeniden başlatıldığında aynı profili kullanır. Eklediğin profil etkinse onu düzenlemek veya kaldırmak için önce başka bir profile geç. Varsayılan profili **Ayarlar** sekmesinden düzenleyebilirsin. Varsayılan modele dönmek için ilgili sunucuyu başlatıp **Modeller** sekmesinde `config.json` profilini etkinleştir.

Slot kaydını yalnızca sunucuda `-np 1` kullanıyorsan ve `--slot-save-path` ile `slotDir` aynı dizini gösteriyorsa aç. Yeni profillerde varsayılan olarak kapalıdır. Profil, adres ve takma ada göre ayrı dosyalar kullanılır. Slot API'si desteklenmiyorsa disk istekleri 60 saniye duraklar. Aynı takma ad altında GGUF dosyasını değiştirirsen o profilin KV dosyalarını temizle.

## Sohbet komutları

Bot bu komutları modele gitmeden önce kontrol eder. Komutlar sohbet hafızasına eklenmez.

- `.yardim` — komut listesini ve botun neler yapabildiğini gösterir.
- `.durum` — modeli, llama-server durumunu, bekleyen mesaj sayısını ve bu sohbetin hafıza/arşiv/özet durumunu gösterir. Sahibin kendi mesajlarında bilgisayar araçlarının durumunu da yazar.
- `.hafiza sil` — yalnızca sahibin kendi mesajlarında çalışır (self chat veya OP sohbette kendi mesajların). Onay ister; `.hafiza sil onayla` yazınca bu sohbetin son hafızasını, tam arşivini, özetini ve kayıtlı llama.cpp slot durumunu siler. Diğer kişilere "yetkin yok" cevabı gider.

Komut cevapları `config.json` içindeki `texts.commands` bölümünden (komut log satırı `texts.logs.command` ile) değiştirilebilir.

## Testler ve CI

`test/features.test.mjs` yedekleme, geri yükleme, akış ve performans hesaplarını sınar. Model indirildiyse Türkçe anlam aramasını da gerçek modelle test eder.

Depoda sahte bir yerel LLM sunucusu kullanan temel duman testleri (`test/smoke.test.mjs`) var. Testler ayrıca önbellek işlemlerini ve örnek ölçümlerle CPU profili seçimini (`test/optimize.test.mjs`) ve web önbelleğini (`test/web.test.mjs`) doğrular. Model, GPU veya WhatsApp hesabı gerekmez. Belge tutarlılık kontrolleri `scripts/check-docs.mjs` dosyasında. SQLite geçişi, arama ve model profilleri `test/memory.test.mjs` ile sınanır.

```bash
npm install
npm test
npm run docs:check
```

Duman testleri geçici bir klasörde çalışır; ayar yüklemeyi, araç listelerini, OP sohbet etiketlerini, sohbet komutlarını, mesaj birleştirmeyi, sohbet başına kuyruğu, LLM zaman aşımını, yönetim arayüzünü (dil seçici, dile göre API hata mesajları, token kontrolü, uç noktalar, sohbet hafızası silme, yeniden başlatma uç noktası ve ayar kaydetme) ve doctor yönetim arayüzü kontrollerini (kapalı, boş token, geçersiz port, dinlemiyor ve dinliyor) kontrol eder. Belge kontrolleri `README.md` ve `README.tr.md` dosyalarının aynı bölüm ve kod bloğu yapısında olduğunu, yerel bağlantıların ve başlık çengellerinin çözüldüğünü, her yardımcı dosyanın iki README'de de anıldığını, iki örnek ayarın aynı üst düzey anahtarlara sahip olduğunu ve tüm anahtarların belgelendiğini, `config.example.en.json` içindeki `texts` anahtarlarının `index.js` varsayılanlarıyla eşleştiğini, servis ve plist örneklerinin temel alanlarını içerdiğini ve CI iş akışının iki kontrolü de çalıştırdığını doğrular. GitHub Actions her push ve pull request'te `npm ci`, `npm test` ve `npm run docs:check` çalıştırır (`.github/workflows/ci.yml`).

## GPU kurulumu (CUDA)

Bot tarafında değişiklik gerekmez; GPU'yu yalnızca `llama-server` kullanır.

1. llama.cpp'nin CUDA derlemesini kullan: hazır CUDA sürümünü indir (`llama-...-bin-win-cuda-x64.zip`) ya da `-DGGML_CUDA=ON` ile derle (örneğin RTX 2080 Ti için `cmake -B build -DGGML_CUDA=ON -DCMAKE_CUDA_ARCHITECTURES=75`). `llama-server --list-devices` komutunun NVIDIA GPU'nu listelediğini kontrol et.
2. GPU'ya verilecek katman sayısını `-ngl N` ile ayarla. Kalan katmanlar CPU'da çalışır; yani hibrit kurulum budur. Sığıyorsa `-ngl 99` tüm katmanları GPU'ya koyar.
3. 16.8 GB'lık örnek model 11 GB karta (örneğin RTX 2080 Ti) tam sığmaz. `-ngl 20` ile başlayıp ayarla:

   ```bash
   llama-server -m C:\LocalAI\models\gemma-4-26B-A4B-it-uncensored-Q4_K_M.gguf ^
     --mmproj C:\LocalAI\models\mmproj-gemma-4-26B-A4B-it-Q8_0.gguf ^
     --alias gemma4-26b -ngl 20 -t 6 -c 16384 -b 1024 -ub 512 -np 1 -fa on ^
     -ctk q8_0 -ctv q8_0 --jinja --host 127.0.0.1 --port 8080 ^
     --slot-save-path C:\LocalAI\llama.cpp\slot-cache
   ```

   - `nvidia-smi` boş VRAM gösterdikçe `-ngl` değerini yükselt. CUDA out of memory hatası alırsan düşür.
   - Küçük modeller (7B-14B Q4) 11 GB'a tam sığar; onlarda `-ngl 99` kullan.
   - MoE modellerde uzman katmanlarının bir kısmını CPU'da tutmak için `--n-cpu-moe N` da kullanabilirsin; bu VRAM boşaltır.
   - `-ngl` değişikliği `config.json` ayarını etkilemez. Modeli ya da promptları değiştirirsen Özelleştirme bölümündeki gibi slot önbelleğini temizle.

## Nasıl çalışır

```text
WhatsApp mesajı ("." ile başlar)
        |
        v
index.js (Baileys) ── mesajı etiketler (OP sohbetinde [Sahip]/[OP])
        |
        v
llama-server /v1/chat/completions  <── memory.sqlite
        |
        v
gelen mesajı alıntılayarak cevap (metin ve isteğe bağlı ekran görüntüsü)
```

- Bot her turda yeni mesajları ve kısa sohbet bağlamını SQLite içine birlikte yazar. Arşivin tamamını belleğe yüklemez.
- OP sohbetinde eski mesajlar özetlenip sistem istemine eklenir. Otomatik hatırlama yalnızca o sohbetin son mesajlar dışında kalan arşivini tarar.
- Slot kaydı açıksa bot kişi ve model bazında KV dosyalarını `slotDir` içinde saklar.
- Cevap son cevaplara çok benziyorsa bot modelden cevabı bir kez yeniden yazmasını ister.

## Çalışma anında oluşan dosyalar

| Dosya | Amacı |
| --- | --- |
| `auth/` | WhatsApp oturumu. Gizli tut. |
| `config.json` | Ayarların. Git'e girmez. |
| `config.json.bak` | Önceki ayarın yedeği (kurulum sihirbazı ve yönetim arayüzü kaydı). |
| `semantic-model/` / `backups/` | Yerel MiniLM dosyaları ve özel SQLite yedekleri. |
| `memory.sqlite` | Mesajlar, arama dizini, özetler, bekleyen mesajlar, model profilleri ve seçim. |
| `memory.sqlite-wal`, `memory.sqlite-shm` | SQLite işlem günlüğü ve paylaşılan bellek. |
| `bot.log` | Log dosyası. |
| `qr.png` | Cihaz bağlamak için geçici QR kodu. |
| `slot-cache` dosyaları (`slotDir`) | llama.cpp KV önbellek dosyaları. |

Bunların hepsi `.gitignore` ile dışarıda tutulur. `config.json`, `auth/` ve bellek dosyalarını asla commit etme.

## Windows yardımcıları

- `start-llama.cmd` / `start-llama-hidden.vbs`: llama-server'ı başlatır. Önce en üstteki yolları düzenle.
- `start-bot.cmd` / `start-bot-hidden.vbs`: botu başlatır.
- `install-autostart.ps1`: Windows Başlangıç klasörüne llama-server ve bot için kısayol ekler:

  ```powershell
  powershell -ExecutionPolicy Bypass -File install-autostart.ps1
  ```

- `download-model.sh`: GGUF dosyasını paralel parçalarla indirir (Windows'ta Git Bash veya herhangi bir bash, Linux, macOS ile çalışır).

## Linux ve macOS yardımcıları

- `start-llama.sh`: llama-server'ı Windows betiğiyle aynı CPU ayarlarıyla başlatır. Varsayılan olarak `~/LocalAI/llama.cpp` ve `~/LocalAI/models` klasörlerini kullanır; `LLAMA_DIR`, `MODEL`, `MMPROJ`, `SLOT_DIR`, `THREADS`, `PORT` veya `ALIAS` ortam değişkenleriyle değiştirilebilir. `config.json` içindeki `slotDir` aynı `SLOT_DIR` olmalı.
- `start-bot.sh`: botu başlatır (`./start-bot.sh`). İki betiği bir kez `chmod +x start-bot.sh start-llama.sh` ile çalıştırılabilir yap.
- `ai-wa-api.service`: botu arka planda çalıştırmak için örnek systemd servisi. Önce `User`, `WorkingDirectory` ve `ExecStart` alanlarını düzenle, sonra:

  ```bash
  sudo cp ai-wa-api.service /etc/systemd/system/
  sudo systemctl daemon-reload
  sudo systemctl enable --now ai-wa-api
  journalctl -u ai-wa-api -f
  ```

  `llama-server`'ı `start-llama.sh` ya da aşağıdaki `llama-server.service` ile ayrıca başlat. systemd birimleri yalnızca Linux içindir; macOS'ta aşağıdaki `ai-wa-api.plist` ve `llama-server.plist` dosyalarını kullan.
- `ai-wa-api.plist`: macOS için örnek launchd ajanı. Botu girişte başlatır ve durduğunda yeniden başlatır. Önce Node.js yolunu (`which node`) ve `WorkingDirectory` alanını düzenle, sonra:

  ```bash
  mkdir -p ~/Library/LaunchAgents
  cp ai-wa-api.plist ~/Library/LaunchAgents/
  launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ai-wa-api.plist
  ```

  `llama-server`'ı ayrıca başlat (`start-llama.sh` veya aşağıdaki `llama-server.plist`). Ajanı durdurup kaldırmak için: `launchctl bootout gui/$(id -u)/ai-wa-api` ve plist dosyasını `~/Library/LaunchAgents/` klasöründen sil. Çıktılar `/tmp/ai-wa-api-launchd.out.log` ve `/tmp/ai-wa-api-launchd.err.log` dosyalarına yazılır.
- `llama-server.service`: llama-server için örnek systemd servisi. Bottan ayrı yönetilir. Önce `User`, `WorkingDirectory` ve `ExecStart` yollarını düzenle, slot klasörünü oluştur, sonra:

  ```bash
  sudo cp llama-server.service /etc/systemd/system/
  sudo systemctl daemon-reload
  sudo systemctl enable --now llama-server
  journalctl -u llama-server -f
  ```

  Botu ve sunucuyu ayrı kontrol et: `sudo systemctl status llama-server ai-wa-api` veya `sudo systemctl restart llama-server`.
- `llama-server.plist`: macOS için llama-server launchd ajanı; bot ajanından ayrıdır. Önce yolları düzenle, slot klasörünü oluştur, sonra:

  ```bash
  cp llama-server.plist ~/Library/LaunchAgents/
  launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/llama-server.plist
  ```

  İki ajanı ayrı başlatıp durdur (`launchctl kickstart -k gui/$(id -u)/llama-server`, `launchctl bootout gui/$(id -u)/llama-server`). Çıktılar `/tmp/llama-server-launchd.out.log` ve `/tmp/llama-server-launchd.err.log` dosyalarına yazılır.

## Özelleştirme

- **Dil**: botun tüm sabit metinleri `config.json` içindeki `texts` nesnesinden değiştirilebilir: araç açıklamaları ve araç sonuçları (`tools`), log satırları (`logs`), yedek cevaplar (`replies`, `replies.pcNotAvailable` dahil), sistem promptuna eklenen satırlar (`system`), `recallBlock`, arşiv özeti promptu (`summaryPrompt`, `summaryOldBlock`), `defaultOpTurnNote`, `repeatRetry` ve `pcTagRetry`. Yazılmayan anahtarlar Türkçe varsayılanları kullanır. `config.example.en.json` tam bir İngilizce `texts` nesnesi içerir; böylece İngilizce kurulumda her şey İngilizce olur, `config.example.json` ise Türkçe varsayılanları kullanır. Başka diller için promptları ve `texts` nesnesini düzenle. `web.js` içindeki web arama sonuçları ve kaynakları Türkçe kalır.
- **Kişilik**: `systemPrompt`, `opSystemPrompt`, `selfSystemPrompt` ve `opTurnNote` alanlarını düzenle.
- **Varsayılan hava durumu konumu**: şehir adı olmayan hava durumu sorusunda `web.js` İstanbul'u kullanır. `web.js` içindeki `DEFAULT_PLACE` değerini değiştir.
- **Cevap uzunluğu**: `maxReplyTokens` değerini değiştir. Promptlar da kısa cevap ister.
- **Varsayılan modeli değiştirmek için** başlatma betiğinde `-m` ile GGUF dosyasını seç. `--alias` ile `config.json` içindeki `model` aynı olmalı. Başka bir profil etkinse [Modeller sekmesinden](#model-profilleri-ve-kv-önbelleği) varsayılan profile dön.
- **KV önbelleği** için Modeller sekmesinden etkin profilin dosyalarını temizle. Panel açılamıyorsa botu durdur, `slotDir` dizinindeki `slot-*.bin` ve `warmup-*.bin` dosyalarını kaldırıp botu yeniden başlat. Eski `warmup.bin` artık kullanılmaz.

## Sorun giderme

Aşağıdaki log satırları varsayılan Türkçe metinlerdir. `config.json` içinde `texts.logs` değiştirildiyse (örneğin `config.example.en.json` ile) log metni farklı olur; parantez içindeki anahtar hangi satıra bakacağını gösterir.

- İlk yanıt yavaşsa **modelin ısınmasını** kontrol et. Sistem istemi veya geçmiş değiştiğinde ilk yanıt daha uzun sürebilir. `bot.log` içinde ısınma satırına (`texts.logs.warmupDone`, varsayılan `Model isindi`) ve hafıza yükleme satırına (`texts.logs.slotLoaded`, varsayılan `... hafizasi yuklendi ...`) bak. Windows’ta CPU iş parçacığı sayısını seçmek için [ölçüm adımlarını](#cpu-performansı-ve-ölçüm) uygula.
- **Logda LLM hatası (`texts.logs.llmError`, varsayılan `LLM hatasi`)**: llama-server çalışmıyor, hazır değil ya da `serverUrl`/`model` yanlış. `http://127.0.0.1:8080/health` adresini ve llama-server konsolunu kontrol et. Zaman aşımında `texts.logs.llmTimeout` satırına bak; bot cevap olarak `texts.replies.llmFailed` metnini gönderir.
- **QR kodu görünmüyor**: `auth/` klasörünü sil ve botu tekrar başlat. Yeni `qr.png` kodunu tara.
- **Oturum kapatılmış (`texts.logs.loggedOut`, varsayılan `loggedOut` içerir)**: WhatsApp oturumu telefondan kaldırılmış. `auth/` klasörünü sil, yeniden başlat ve cihazı tekrar bağla.
- **Bilgisayar araçları yalnızca sahibin mesajlarında çalışır diyor**: bu normaldir. `pc_run` ve `pc_screenshot` yalnızca self chat'te ya da OP sohbetindeki sahibin kendi mesajlarında ve yalnızca Windows'ta çalışır.
- **Bilgisayar aracı program başlatamıyor**: bot PowerShell'i kullanıcı ana klasöründen çalıştırır. Komutları etkileşimsiz tut (girdi bekleyen komutlar verme).

## Güvenlik notları

- `pc_run` ve `pc_screenshot` varsayılan olarak kapalıdır. Yalnızca `config.json` içinde `enablePcTools: true` yaptıktan sonra ve yalnızca sahibin kendi mesajlarında çalışırlar (self chat veya OP sohbette kendi mesajların). `pc_run` PowerShell komutlarını senin Windows kullanıcı yetkilerinle çalıştırır. Sahibin WhatsApp hesabını ve `opIds` / `opChatIds` listelerini bilgisayarına tam erişim olarak düşün.
- `allowedIds` listesini yalnızca güvendiğin kişilerle dolu tut. Liste boşsa bot herkesten gelen `.` mesajlarına cevap verir; başlangıçta uyarı yazar. `opIds` veya `opChatIds` boşsa da başlangıçta uyarı verir.
- Yönetim arayüzü varsayılan olarak kapalıdır, `adminHost` (varsayılan `127.0.0.1`) üzerinde dinler ve `adminToken` ister. Tokenı gizli tut ve portu ağa açma; uzaktan erişim için SSH tüneli kullan.
- `auth/` klasörü tam bir WhatsApp oturumudur. Paylaşma ve commit etme.
- Bu köprü yerel model sunucunla konuşur ama web arama sonuçlarını herkese açık servislerden de çeker (Open-Meteo, Bing, Google News, Wikipedia).
- WhatsApp'ı resmî olmayan kütüphanelerle otomatikleştirmek WhatsApp'ın şartlarına aykırı olabilir. Sorumlu kullan, risk sana aittir.
- Güvenlik açığı bildirmek için [SECURITY.md](SECURITY.md) dosyasını izle. Açık istismar ayrıntılarıyla herkese açık bir sorun kaydı açma.

## Lisans

Bu proje [MIT Lisansı](LICENSE) ile lisanslıdır.

Telif hakkı (c) 2026 tr1ckyv2
