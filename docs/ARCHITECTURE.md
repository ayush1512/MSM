# MSM – Architecture & Flow Description

> **MSM (Medical Shop Management)** is a full-stack web application that helps pharmacy / medical-shop owners manage stock, process prescriptions with AI-powered OCR, track customers and sales, and scan supplier bills.

---

## Table of Contents

1. [High-Level System Architecture](#1-high-level-system-architecture)
2. [Component Overview](#2-component-overview)
3. [Core User-Journey Flows](#3-core-user-journey-flows)
   - [3.1 Authentication (Email / Google OAuth)](#31-authentication--email--google-oauth)
   - [3.2 Prescription Upload & AI Extraction](#32-prescription-upload--ai-extraction)
   - [3.3 Stock Management](#33-stock-management)
   - [3.4 Bill Scanning](#34-bill-scanning)
4. [Data Flow & Persistence](#4-data-flow--persistence)
5. [External Integrations](#5-external-integrations)
6. [Deployment & Runtime](#6-deployment--runtime)
7. [Key Configuration / Environment Variables](#7-key-configuration--environment-variables)

---

## 1. High-Level System Architecture

```mermaid
graph TD
    Browser["Browser\n(React + Vite)"]

    subgraph "Flask Backend (service/)"
        App["app.py\nFlask Application"]
        Routes["Blueprint Routes\n/user  /prescription\n/stock  /product\n/bill-scanner  /customers  /sales"]
        Auth["Auth Layer\nSession + Google OAuth"]
        PrescProc["PrescriptionProcessor\n(AI Pipeline)"]
        BillProc["BillProcessor\n(OCR Pipeline)"]
        MedEnrich["MedicineEnrichmentService\n(Web Scraper)"]
    end

    subgraph "External Services"
        Mongo["MongoDB Atlas\n(Cloud DB)"]
        Cloudinary["Cloudinary\n(Image CDN)"]
        TogetherAI["Together AI\n(Llama-Vision LLM)"]
        GoogleOAuth["Google OAuth 2.0"]
        WebScraper["Pharmacy Sites\nNetmeds / 1mg / PharmEasy"]
    end

    Browser -->|"REST API (JSON)\nhttp://localhost:5000"| App
    App --> Routes
    Routes --> Auth
    Routes --> PrescProc
    Routes --> BillProc
    Routes --> MedEnrich
    PrescProc -->|"upload image"| Cloudinary
    PrescProc -->|"vision prompt"| TogetherAI
    BillProc -->|"upload image"| Cloudinary
    MedEnrich -->|"scrape product data"| WebScraper
    Routes -->|"CRUD"| Mongo
    Auth -->|"OAuth2 flow"| GoogleOAuth
```

---

## 2. Component Overview

| Layer | Technology | Location | Responsibility |
|---|---|---|---|
| **Frontend** | React 19, Vite, Chakra UI, TailwindCSS, React Router | `Frontend/` | SPA — admin dashboard, forms, route navigation |
| **Backend** | Python 3, Flask, Authlib, PyMongo | `service/` | REST API, business logic, auth, AI orchestration |
| **Database** | MongoDB Atlas (cloud) | managed | Persistent storage for all entities |
| **Image CDN** | Cloudinary | managed | Prescription & product image hosting / delivery |
| **AI / Vision** | Together AI (meta-llama/Llama-Vision-Free) | managed | Prescription text extraction from images |
| **Medicine data** | Web scraping (Netmeds, 1mg, PharmEasy) | `service/Medicine/` | Enriching medicine catalogue on demand |
| **Auth** | Flask session + Google OAuth 2.0 (Authlib) | `service/routes/users.py` | User identity and session management |

### Backend module structure

```
service/
├── app.py                  # Flask entry point, CORS, Cloudinary, session config
├── config.py               # MongoDB URI + database name
├── routes/
│   ├── __init__.py         # Blueprint registration & OAuth init
│   ├── users.py            # /user/* + /login/google + /google/callback
│   ├── prescription.py     # /prescription/*
│   ├── product.py          # /medicine/*  /product/*
│   ├── stock.py            # /stock/*
│   ├── bill_scanner.py     # /bill-scanner/*
│   ├── customers.py        # /customers/*
│   └── sales.py            # /sales/*
├── Prescription/
│   ├── models/             # Prescription document schema
│   └── services/
│       ├── cloudinary_service.py   # upload_to_cloudinary()
│       ├── together_ai_service.py  # TogetherAIService.analyze_image()
│       ├── text_process.py         # TextProcess.analyze_text()  (regex/NLP)
│       ├── prescription_processor.py # PrescriptionProcessor (orchestrator)
│       └── db_service.py           # DatabaseService (PyMongo wrapper)
├── BillScanner/            # Bill OCR pipeline
├── Medicine/               # Medicine catalogue + web-scraper enrichment
├── Product/                # Product models + image processing
└── users/                  # User model + profile image service
```

### Frontend page / route map

| Route | Component | Purpose |
|---|---|---|
| `/admin/default` | `MainDashboard` | KPI overview, inventory summary |
| `/admin/prescription` | `PrescriptionPage` | Upload & view prescriptions |
| `/admin/product-place` | `Productplace` | Medicine catalogue |
| `/admin/stock` | `StockManagement` | Stock levels, expiry, movement |
| `/admin/customers` | `CustomerDashboard` | Customer list & details |
| `/admin/bills` | `BillSection` | Supplier bill list |
| `/admin/bills/:id` | `BillPage` | Single bill detail |
| `/admin/profile` | `Profile` | User profile management |

---

## 3. Core User-Journey Flows

### 3.1 Authentication – Email / Google OAuth

```mermaid
sequenceDiagram
    actor User
    participant FE as React SPA
    participant BE as Flask /user
    participant DB as MongoDB (User)
    participant G as Google OAuth

    %% Email signup / login
    User->>FE: Fill email + password form
    FE->>BE: POST /user/signup  OR  POST /user/login
    BE->>DB: find_one({email})
    DB-->>BE: user document (or null)
    BE->>BE: generate_password_hash / check_password_hash
    BE->>BE: session["user"] = email
    BE-->>FE: 200 {email} / 201 {email}
    FE-->>User: Redirect to /admin/default

    %% Google OAuth
    User->>FE: "Sign in with Google"
    FE->>BE: GET /login/google
    BE->>G: authorize_redirect (nonce stored in session)
    G-->>User: Google consent screen
    User->>G: Grant permission
    G->>BE: GET /google/callback?code=...
    BE->>G: exchange code → token + user_info
    BE->>DB: upsert user (email, username, password=None)
    BE->>BE: session["user"] = email
    BE-->>FE: 302 redirect FRONTEND_URL/admin/default
```

**Session guard** – every protected route checks `"user" in session`. If absent, the backend returns `401`.

---

### 3.2 Prescription Upload & AI Extraction

```mermaid
sequenceDiagram
    actor Pharmacist
    participant FE as React SPA
    participant BE as Flask /prescription
    participant PP as PrescriptionProcessor
    participant CLD as Cloudinary
    participant AI as Together AI (LLM)
    participant DB as MongoDB (prescriptions)

    Pharmacist->>FE: Select prescription image
    FE->>BE: POST /prescription/process  (multipart image)
    BE->>BE: Check session
    BE->>PP: process_prescription_image(image_file, session)
    PP->>CLD: upload image
    CLD-->>PP: {secure_url, public_id}
    PP->>AI: analyze_image(image_url)  [Llama-Vision-Free prompt]
    AI-->>PP: raw extracted text
    PP->>PP: TextProcess.analyze_text() — regex / NLP extraction
    PP->>DB: insert prescription document
    DB-->>PP: inserted_id
    PP-->>BE: {success, image_data, prescription_data}
    BE-->>FE: 200 JSON response
    FE-->>Pharmacist: Display structured prescription + edit form

    Pharmacist->>FE: Edit / confirm fields
    FE->>BE: PUT /prescription/<id>
    BE->>DB: update_one({_id}, {$set: fields})
    BE-->>FE: {success: true}
```

---

### 3.3 Stock Management

```mermaid
sequenceDiagram
    actor User
    participant FE as React SPA
    participant BE as Flask /stock
    participant DB as MongoDB (Stock + Medicine)

    User->>FE: Open Stock Dashboard
    FE->>BE: GET /stock/inventory-summary
    FE->>BE: GET /stock/expiring-soon
    FE->>BE: GET /stock/products-to-purchase
    FE->>BE: GET /stock/inventory-movement
    BE->>DB: count / find queries on Stock + Medicine collections
    DB-->>BE: aggregated data
    BE-->>FE: JSON responses
    FE-->>User: KPI cards, charts, tables

    User->>FE: Add stock (bulk upload)
    FE->>BE: POST /stock/bulk-add  [{name, batch, expiry, qty, price}]
    BE->>DB: find_or_create Medicine document
    BE->>DB: insert Stock document
    BE-->>FE: {message, items}
```

---

### 3.4 Bill Scanning

```mermaid
sequenceDiagram
    actor User
    participant FE as React SPA
    participant BE as Flask /bill-scanner
    participant BP as BillProcessor
    participant CLD as Cloudinary
    participant DB as MongoDB (Bills)

    User->>FE: Upload supplier bill (image / PDF)
    FE->>BE: POST /bill-scanner/upload  (multipart file)
    BE->>BP: process_bill_file(file)
    BP->>CLD: upload file
    CLD-->>BP: CDN URL
    BP->>BP: OCR / text extraction
    BP->>DB: insert Bill document
    DB-->>BP: inserted_id
    BE-->>FE: [{bill_id, products, extracted_text}]
    FE-->>User: Show parsed bill details
```

---

## 4. Data Flow & Persistence

All data is stored in **MongoDB Atlas** (database name: `MSM`).

### Collections

| Collection | Key Fields | Written by | Read by |
|---|---|---|---|
| `User` | `email`, `username`, `password` (hashed), `registration_mode`, `shop_name`, `phone_no`, `image_data` | `/user/signup`, `/google/callback`, `update_profile` | `/check-login`, `user_info`, protected routes |
| `prescriptions` | `hospital_info`, `doctor_info`, `patient_info`, `medications[]`, `image_data`, `shop_owner`, timestamps | `PrescriptionProcessor` | `/prescription/<id>` (GET/PUT) |
| `Medicine` | `product_name`, `salt_composition`, `product_price`, `side_effects[]`, `sub_category`, `image_url` | `MedicineEnrichmentService`, `/stock/bulk-add` | `/medicine/search`, stock routes |
| `Stock` | `medicine_id`, `batch_no`, `mfg_date`, `exp_date`, `mrp`, `quantity`, `shop_owner`, timestamps | `/stock/bulk-add`, bill scanner | `/stock/inventory-*`, `/stock/expiring-soon` |
| `Bills` | `original_filename`, `upload_date`, `image_url`, `extracted_text`, `bill_details`, `products[]` | `BillProcessor` | `/bill-scanner/*` |
| `Customers` | customer profile fields | `/customers/*` | `/customers/*` |
| `Sales` | sale records | `/sales/*` | `/sales/*` |

### Image / File Storage

All uploaded images (prescriptions, product images, profile photos) are persisted in **Cloudinary**. MongoDB stores only the `secure_url` and `public_id` returned by Cloudinary — no binary data is stored in the database.

### Caching

There is currently **no application-level cache** (Redis, memcache, etc.). All reads hit MongoDB directly. The keep-alive ping thread (`app.py`) is the only background process.

---

## 5. External Integrations

| Service | Purpose | Auth method | Key env vars |
|---|---|---|---|
| **MongoDB Atlas** | Primary database | Connection string with credentials | `MONGODB_URI` |
| **Cloudinary** | Image upload & CDN hosting | API key / secret | `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` |
| **Together AI** | Vision LLM for prescription OCR (`meta-llama/Llama-Vision-Free`) | Bearer token | `TOGETHER_API_KEY` |
| **Google OAuth 2.0** | Social login | OAuth 2.0 client credentials | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` |
| **Netmeds / 1mg / PharmEasy** | Medicine catalogue enrichment (web scraping) | None (public pages) | — |

### Medicine Enrichment Pipeline

```
medicine name
    │
    ▼
MedicineEnrichmentService.find_or_enrich_medicine()
    │
    ├─► MongoDB lookup (exact / fuzzy match) ──► found? return cached
    │
    └─► web_scraper.scrape_medicine_data(name)
            │
            ├─► Netmeds
            ├─► 1mg
            └─► PharmEasy
                │
                ▼
        Merge + save to Medicine collection
```

---

## 6. Deployment & Runtime

### Local Development

```
# Start both servers together
bash start_dev.sh          # Linux / macOS
run_dev.bat                # Windows

# Backend  →  http://localhost:5000   (Flask, debug mode)
# Frontend →  http://localhost:5173   (Vite dev server)
```

The backend reads `FLASK_ENV=development` to enable Flask debug mode.

### Production (Render)

- The Flask app is deployed to **Render** (free tier).
- `RENDER=true` env var activates a background **keep-alive thread** (`keep_alive()`) that self-pings every 5 minutes to prevent spin-down.
- `RENDER_EXTERNAL_HOSTNAME` overrides the default hostname used for pinging.
- `PORT` env var sets the listening port (default `5000`).
- The React SPA is built with `npm run build` and served separately (or as a static asset).

### CORS

The backend allows cross-origin requests **only** from `http://localhost:5173` and `http://127.0.0.1:5173`. For production the allowed origin must be updated to the deployed frontend URL.

### Session Security

| Setting | Value | Notes |
|---|---|---|
| `SESSION_COOKIE_SAMESITE` | `Lax` | Suitable for same-site + OAuth redirect flows |
| `SESSION_COOKIE_SECURE` | `False` (dev) | Set to `True` in HTTPS production |
| `SESSION_COOKIE_HTTPONLY` | `True` | Prevents JS access to session cookie |
| `PERMANENT_SESSION_LIFETIME` | `86400 s` (1 day) | Session expiry |

---

## 7. Key Configuration / Environment Variables

Copy `service/.env` and populate the following variables:

```dotenv
# ── Flask ──────────────────────────────────────────────────────────
SECRET_KEY=<random-secret>           # Flask session signing key
FLASK_ENV=development                # 'development' enables debug mode
PORT=5000                            # Listening port (Render sets this automatically)

# ── MongoDB ────────────────────────────────────────────────────────
MONGODB_URI=mongodb+srv://user:pass@cluster.mongodb.net/

# ── Cloudinary ─────────────────────────────────────────────────────
CLOUDINARY_CLOUD_NAME=<cloud-name>
CLOUDINARY_API_KEY=<api-key>
CLOUDINARY_API_SECRET=<api-secret>

# ── Together AI ────────────────────────────────────────────────────
TOGETHER_API_KEY=<api-key>

# ── Google OAuth ───────────────────────────────────────────────────
GOOGLE_CLIENT_ID=<client-id>
GOOGLE_CLIENT_SECRET=<client-secret>

# ── Frontend URL (used for OAuth redirect after login) ─────────────
# Trailing slash is required – the backend appends paths directly (e.g. "admin/default")
FRONTEND_URL=http://localhost:5173/

# ── Render (production only) ───────────────────────────────────────
RENDER=true                          # Activates keep-alive thread
RENDER_EXTERNAL_HOSTNAME=your-app.onrender.com
```

> **Security note:** Never commit `.env` to version control. The repository's `.gitignore` should exclude `service/.env`.
