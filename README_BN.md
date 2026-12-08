# NoyonX Media Save Pro — বাংলা গাইড

যে ভিডিও/মিডিয়া আপনার নিজের বা ডাউনলোডের অনুমতি আছে, সেগুলো সেভ করার ওয়েব অ্যাপ ও API। ভেতরে **yt-dlp** ও **FFmpeg** ব্যবহার হয়।

> ⚠️ শুধু নিজের বা অনুমতিপ্রাপ্ত কনটেন্ট ডাউনলোড করুন। এই অ্যাপ DRM, লগইন, প্রাইভেট কনটেন্ট বা প্ল্যাটফর্মের সুরক্ষা **বাইপাস করে না**।

## কী কী আছে
- রেসপন্সিভ NoyonX UI (মোবাইল + ডেস্কটপ)
- লিংক বিশ্লেষণ, কোয়ালিটি বাছাই (Best থেকে 144p–4K, যতটা সোর্সে আছে), MP4 ভিডিও ও MP3 অডিও
- ডাউনলোড কিউ, লাইভ প্রগ্রেস/স্পিড/ETA, Cancel ও Resume (সর্বোচ্চ ৩ বার)
- ডাউনলোড হিস্ট্রি শুধু **আপনার ব্রাউজারে** থাকে (অন্যরা দেখতে পায় না)
- নিরাপত্তা: শুধু অনুমোদিত ডোমেইন, SSRF সুরক্ষা (localhost/private IP/অনিরাপদ রিডাইরেক্ট ব্লক), প্রতি IP রেট লিমিট, কিউ ও প্রতি IP জব লিমিট, ফাইল সাইজ/সময়/ভিডিও দৈর্ঘ্য লিমিট, নিরাপদ এরর মেসেজ (সার্ভারের পাথ/ভেতরের এরর দেখায় না)

## সমর্থিত সাইট (স্বয়ংক্রিয়)
কোনো হার্ডকোড তালিকা নেই। yt-dlp যে সাইটগুলো সাপোর্ট করে (বর্তমান সংস্করণে ১৭০০+ এক্সট্র্যাক্টর) সেগুলো এবং সরাসরি পাবলিক মিডিয়া লিংক (generic) চলবে। তালিকা দেখুন: `GET /api/extractors` (`?q=vimeo` দিয়ে খুঁজুন)। yt-dlp আপডেট হলে নতুন সাইট নিজে থেকেই যোগ হয়।
চাইলে `RESTRICT_HOSTS=youtube.com,vimeo.com` দিয়ে সীমাবদ্ধ করা যায়, `BLOCKED_HOSTS` দিয়ে কিছু সাইট বন্ধ করা যায়। পুরনো `ALLOWED_HOSTS` এখন কাজ করে না।
তালিকায় থাকা মানেই কাজ করবে — এমন নিশ্চয়তা নেই (লগইন/বট চেক/ভৌগোলিক বাধা থাকলে ব্যর্থ হবে)।

## নিরাপত্তা (SSRF)
- শুধু `https://` ও পোর্ট ৪৪৩; localhost, প্রাইভেট/লুপব্যাক/লিংক-লোকাল/রিজার্ভড IP, IPv4-mapped/NAT64/6to4 IPv6 ব্লক।
- DNS রেজাল্টের প্রতিটি IP পাবলিক হতে হবে; প্রতিটি রিডাইরেক্ট হপ যাচাই হয়।
- yt-dlp ও ffmpeg-এর **সব** নেটওয়ার্ক ট্র্যাফিক অ্যাপের ভেতরের ফিল্টারিং প্রক্সির (`lib/netguard.js`) মধ্য দিয়ে যায়: শুধু HTTPS ৪৪৩, শুধু পাবলিক IP। তাই রিডাইরেক্ট বা সেকেন্ডারি মিডিয়া রিকোয়েস্টও প্রাইভেট নেটওয়ার্কে যেতে পারে না।

---

## Render-এ ডিপ্লয় (Free Web Service + Docker)

1. কোড GitHub-এ পুশ করুন (`render-deploy-fix` ব্রাঞ্চ মার্জ করুন বা সরাসরি ডিপ্লয় করুন)।
2. [dashboard.render.com](https://dashboard.render.com) → **New +** → **Web Service** → আপনার `media-save-pro` রিপো সিলেক্ট করুন।
3. সেটিংস:
   - **Language/Runtime:** `Docker` (Render নিজেই `Dockerfile` ধরবে)
   - **Branch:** `render-deploy-fix` (অথবা `main`, মার্জের পর)
   - **Instance Type:** `Free`
   - **Health Check Path:** `/api/health`
4. **Environment Variables** (সব ঐচ্ছিক — কিছু না দিলেও চলবে):

   | নাম | ডিফল্ট | কাজ |
   |---|---|---|
   | `PORT` | Render নিজে দেয় | **নিজে সেট করবেন না** |
   | `TRUST_PROXY` | `1` | Render-এ `1` ই ঠিক |
   | `RESTRICT_HOSTS` | খালি | ঐচ্ছিক: শুধু এই ডোমেইনগুলো (কমা দিয়ে) |
   | `BLOCKED_HOSTS` | খালি | ঐচ্ছিক: এই ডোমেইনগুলো বন্ধ |
   | `YTDLP_AUTO_UPDATE_HOURS` | `24` | yt-dlp অটো-আপডেট (০ = বন্ধ) |
   | `MAX_CONCURRENT` | `1` | একসাথে কয়টি ডাউনলোড (Free-তে ১ রাখুন) |
   | `MAX_QUEUE` | `10` | কিউতে সর্বোচ্চ জব |
   | `MAX_JOBS_PER_IP` | `2` | প্রতি IP সর্বোচ্চ চলমান জব |
   | `MAX_FILESIZE_MB` | `1024` (১ GB) | সর্বোচ্চ ফাইল সাইজ |
   | `MAX_DURATION_SEC` | `3600` | সর্বোচ্চ ভিডিও দৈর্ঘ্য |
   | `DOWNLOAD_TIMEOUT_SEC` | `900` | একটি ডাউনলোডের সময়সীমা |
   | `JOB_TTL_MIN` | `30` | ফাইল কতক্ষণ থাকবে |
   | `RATE_LIMIT_ANALYZE` / `RATE_LIMIT_DOWNLOAD` | `12` / `8` | প্রতি IP, ১০ মিনিটে |
   | `API_KEY` | খালি | সেট করলে API-তে `x-api-key` হেডার লাগবে (পাবলিক সাইটে সাধারণত খালি রাখুন) |

5. **Create Web Service** চাপুন। প্রথম বিল্ডে কয়েক মিনিট লাগে।
6. ডিপ্লয় শেষে `https://আপনার-সার্ভিস.onrender.com/api/health` খুলুন — `{"ok":true,...}` আসলে ঠিক আছে।

> বিকল্প: রিপোতে `render.yaml` আছে — **New + → Blueprint** দিয়েও ডিপ্লয় করা যায়।

### yt-dlp আপডেট
সাইটগুলো প্রায়ই বদলায়, তাই yt-dlp-ও আপডেট দরকার। Render → **Manual Deploy → Clear build cache & deploy** দিলে নতুন yt-dlp ইনস্টল হয়। এছাড়া Docker ইমেজে অ্যাপ প্রতি ২৪ ঘণ্টায় নিজে `pip install -U yt-dlp` চালায়। নির্দিষ্ট সংস্করণ চাইলে `--build-arg YTDLP_VERSION=...`।

---

## ⚠️ Render Free-এর সীমাবদ্ধতা (গুরুত্বপূর্ণ)
- **ফাইলসিস্টেম স্থায়ী নয়।** ডাউনলোড করা ফাইল `/tmp`-এ থাকে; রিস্টার্ট, নতুন ডিপ্লয় বা স্পিন-ডাউনে **মুছে যায়**। এছাড়া অ্যাপ নিজেই `JOB_TTL_MIN` মিনিট পর ফাইল মুছে দেয়। তাই ডাউনলোড শেষ হলেই "Save file" চেপে ফাইল নামিয়ে নিন।
- **স্পিন-ডাউন:** ১৫ মিনিট কেউ না ঢুকলে সার্ভিস ঘুমিয়ে যায়; প্রথম রিকোয়েস্টে ~১ মিনিট লাগতে পারে। চলমান জবও হারাতে পারে।
- মেমোরি ৫১২ MB, তাই `MAX_CONCURRENT=1` ও ছোট ফাইল লিমিট রাখুন।
- **YouTube/Facebook/Instagram/TikTok** প্রায়ই ডেটা-সেন্টার IP (Render সহ) ব্লক করে বা "bot নই প্রমাণ করুন/লগইন করুন" চায়। এই অ্যাপ লগইন/কুকি দিয়ে সেই সুরক্ষা পার করার চেষ্টা **করে না**, তাই এসব সাইটের অনেক লিংকে এরর আসতে পারে। কোন সাইট আসলে কাজ করছে তা ডিপ্লয়ের পর নিজে পরীক্ষা করুন।
- ইন-মেমরি কিউ: রিস্টার্ট হলে চলমান জব হারায়।

---

## লোকাল / Termux
```bash
pkg update -y && pkg upgrade -y
pkg install nodejs-lts python ffmpeg -y
python -m pip install -U yt-dlp
npm install
cp .env.example .env
npm start     # http://127.0.0.1:3000
```
অথবা `bash START_TERMUX.sh`। Windows: Node.js, Python 3, FFmpeg ইনস্টল করে `py -m pip install -U yt-dlp`, `npm install`, `npm start`।

লোকালি Docker:
```bash
docker build -t noyonx .
docker run --rm -p 3000:10000 -e PORT=10000 noyonx
```

## API
সব এন্ডপয়েন্ট `/api`-এর অধীনে (`API_KEY` সেট থাকলে `x-api-key` হেডার লাগবে; health, config ও ফাইল ডাউনলোড বাদে)।

- `GET /api/health` — স্ট্যাটাস
- `GET /api/config` — অনুমোদিত ডোমেইন ও লিমিট
- `POST /api/analyze` `{ "url": "https://..." }` — মেটাডেটা ও ফরম্যাট
- `POST /api/download` `{ "url": "...", "title": "...", "quality": "best|144|...|2160", "audioOnly": false }` → `202 { id }`
- `GET /api/jobs/:id` — প্রগ্রেস
- `POST /api/jobs/:id/cancel`, `POST /api/jobs/:id/retry`
- `GET /api/jobs/:id/file` — সম্পন্ন ফাইল

## টেস্ট চালানো
```bash
npm install
npm run check   # সিনট্যাক্স চেক
npm test        # স্বয়ংক্রিয় টেস্ট (fake yt-dlp দিয়ে, ইন্টারনেট লাগে না)
```

## লাইসেন্স
MIT (LICENSE দেখুন)। yt-dlp ও FFmpeg আলাদা প্রকল্প, নিজ নিজ লাইসেন্সে।
