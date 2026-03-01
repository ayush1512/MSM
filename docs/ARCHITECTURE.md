# MSM – Medicine Shop Management: Architecture & Flow

## Table of Contents

1. [High-Level System Architecture](#1-high-level-system-architecture)
2. [Component Overview](#2-component-overview)
3. [Request / Response Flow – Core User Journeys](#3-request--response-flow--core-user-journeys)
4. [Data Flow & Persistence](#4-data-flow--persistence)
5. [External Integrations](#5-external-integrations)
6. [Deployment & Runtime Assumptions](#6-deployment--runtime-assumptions)
7. [Key Configuration / Environment Variables](#7-key-configuration--environment-variables)

---

## 1. High-Level System Architecture

MSM is a full-stack web application that helps medicine shop owners manage inventory, sales, customers, bills, and prescriptions. It follows a classic **client/server** architecture with an AI-assisted enrichment layer.

```mermaid
flowchart TD
    subgraph Client["Frontend (React + Vite · port 5173)"]
        UI["React Pages\n(Dashboard · Products · Sales\n Customers · Prescriptions · Bills)"]
        Axios["Axios HTTP client"]
    end

    subgraph Server["Backend (Flask · port 5000)"]
        App["app.py\n(Flask app, CORS, session)"]
        Routes["Blueprint Routes\n/user  /bill-scanner  /medicine\n/product  /customers  /sales\n/stock  /prescription"]
        Auth["Auth Layer\n(Session cookies · Google OAuth)"]
        Services["Domain Services\n(BillProcessor · PrescriptionProcessor\n MedicineEnrichment · ImageProcessor)"]
    end

    subgraph External["External Services"]
        MongoDB[("MongoDB Atlas\nDatabase")]
        Cloudinary["Cloudinary\nImage CDN"]
        TogetherAI["Together AI\nLLM / OCR"]
        GoogleOAuth["Google OAuth 2.0"]
        Render["Render.com\nHosting"]
    end

    UI -- "REST API calls (JSON)" --> Axios
    Axios -- "HTTP / HTTPS" --> App
    App --> Routes
    Routes --> Auth
    Routes --> Services
    Services -- "pymongo" --> MongoDB
    Services -- "cloudinary SDK" --> Cloudinary
    Services -- "REST" --> TogetherAI
    Auth -- "Authlib" --> GoogleOAuth
    Render -- "self-ping every 5 min" --> App
```

---

## 2. Component Overview

### 2.1 Frontend (`/Frontend`)

| Layer | Technology | Purpose |
|---|---|---|
| Framework | React 19 + Vite | SPA scaffolding and hot-reload dev server |
| Styling | TailwindCSS + Chakra UI | Utility-first + component library |
| Charts | ApexCharts | Dashboard analytics |
| Routing | React Router | Client-side navigation |
| HTTP | Axios | Typed API calls with credential support |

**Key Pages / Modules**

```
Frontend/src/
├── pages/
│   ├── Login/           – Email/password & Google OAuth sign-in
│   ├── Dashboard.jsx    – Landing after login
│   ├── AdminPage/
│   │   ├── default/     – Analytics dashboard
│   │   ├── product/     – Medicine catalogue management
│   │   ├── stock/       – Inventory management
│   │   ├── customer/    – Customer management
│   │   └── billSection/ – Bills list & details
│   ├── SalePage.jsx     – Create & record a sale
│   ├── Prescription/    – Upload & view prescriptions
│   └── ProductScanner.jsx – Scan a bill image
└── components/          – Navbar, Sidebar, Cards, Charts, etc.
```

### 2.2 Backend (`/service`)

```
service/
├── app.py                         – Flask app factory; CORS, sessions, Cloudinary, keep-alive
├── config.py                      – MongoDB connection string & DB name
├── routes/
│   ├── __init__.py                – Blueprint registration
│   ├── users.py                   – Auth endpoints (signup, login, logout, Google OAuth)
│   ├── bill_scanner.py            – Bill upload, parse & save
│   ├── product.py                 – Medicine CRUD + search + enrichment
│   ├── customers.py               – Customer CRUD
│   ├── sales.py                   – Sales recording, stock decrement
│   ├── stock.py                   – Stock CRUD
│   └── prescription.py            – Prescription upload & retrieval
├── BillScanner/
│   ├── bill_processor.py          – Sends bill image to Together AI, parses response
│   └── models.py                  – Bill → MongoDB serialisation
├── Medicine/
│   └── enrichment_service.py      – Fetches & caches medicine metadata
├── Prescription/services/
│   ├── db_service.py              – All MongoDB operations (single DB service class)
│   ├── prescription_processor.py  – Sends prescription image to Together AI
│   ├── together_ai_service.py     – Wrapper around Together AI Inference API
│   └── cloudinary_service.py      – Upload helpers for Cloudinary
├── Product/
│   ├── image_processor.py         – Image pre-processing before upload
│   └── models.py                  – Medicine & Stock model classes
└── users/
    ├── models/user.py             – User model (hashed password, OAuth flag)
    └── services/user_image_service.py – Profile image upload
```

---

## 3. Request / Response Flow – Core User Journeys

### 3.1 Authentication

```mermaid
sequenceDiagram
    actor User
    participant FE as Frontend
    participant BE as Flask /user
    participant DB as MongoDB (User)
    participant GO as Google OAuth

    alt Email / Password login
        User->>FE: Enter credentials
        FE->>BE: POST /user/login {email, password}
        BE->>DB: Find user by email
        DB-->>BE: User doc (hashed password)
        BE->>BE: check_password_hash()
        BE-->>FE: 200 OK + Set-Cookie (session)
        FE-->>User: Redirect → Dashboard
    else Google OAuth
        User->>FE: "Sign in with Google"
        FE->>BE: GET /google/authorize
        BE-->>FE: Redirect → Google consent screen
        User->>GO: Approve access
        GO-->>BE: GET /google/callback?code=...
        BE->>DB: Upsert user (registration_mode="Google")
        BE-->>FE: Redirect → Dashboard + Set-Cookie
    end
```

### 3.2 Bill Scanning (Inventory from Receipt)

```mermaid
sequenceDiagram
    actor Owner
    participant FE as Frontend
    participant BE as Flask /bill-scanner
    participant CL as Cloudinary
    participant AI as Together AI
    participant DB as MongoDB

    Owner->>FE: Upload bill image
    FE->>BE: POST /bill-scanner/upload (multipart)
    BE->>CL: Upload image → get secure URL
    CL-->>BE: image_url
    BE->>AI: Send image_url + prompt (extract products)
    AI-->>BE: JSON (product list, quantities, prices)
    BE->>DB: Save Bill document (Bills collection)
    DB-->>BE: bill_id
    BE-->>FE: 200 OK {bill_id, products[]}

    Owner->>FE: Click "Save to Inventory"
    FE->>BE: POST /bill-scanner/save-products {bill_id, products[]}
    BE->>DB: Upsert Medicine docs + create Stock entries
    DB-->>BE: saved_ids[]
    BE-->>FE: 200 OK {saved: N}
```

### 3.3 Product Search with AI Enrichment

```mermaid
sequenceDiagram
    actor Owner
    participant FE as Frontend
    participant BE as Flask /medicine
    participant DB as MongoDB (Medicine)
    participant AI as Together AI

    Owner->>FE: Type medicine name
    FE->>BE: GET /medicine/search?term=Paracetamol&auto_enrich=true
    BE->>DB: Text search on Medicine collection
    alt Found in DB
        DB-->>BE: Medicine doc(s)
        BE-->>FE: 200 OK {results[]}
    else Not found / enrich=true
        BE->>AI: Request medicine metadata (description, side-effects, etc.)
        AI-->>BE: Enriched JSON
        BE->>DB: Insert / update Medicine doc
        DB-->>BE: Updated doc
        BE-->>FE: 200 OK {results[]} (enriched)
    end
```

### 3.4 Recording a Sale

```mermaid
sequenceDiagram
    actor Owner
    participant FE as Frontend
    participant BE as Flask /sales
    participant DB as MongoDB

    Owner->>FE: Select customer + medicines + quantities
    FE->>BE: POST /sales {shop_owner, customer_id, medicines[], discount}
    BE->>DB: Validate stock quantities (Stock collection)
    loop For each medicine
        BE->>DB: Decrement stock quantity
    end
    BE->>DB: Insert Sale document (Sales collection)
    DB-->>BE: sale_id
    BE-->>FE: 200 OK {sale_id, total_amount}
    FE-->>Owner: Show invoice
```

### 3.5 Prescription Processing

```mermaid
sequenceDiagram
    actor Owner
    participant FE as Frontend
    participant BE as Flask /prescription
    participant CL as Cloudinary
    participant AI as Together AI
    participant DB as MongoDB

    Owner->>FE: Upload prescription image
    FE->>BE: POST /prescription/upload (multipart)
    BE->>CL: Upload image → get URL
    CL-->>BE: image_url
    BE->>AI: Send image_url + prompt (extract doctor, patient, medications)
    AI-->>BE: Structured JSON
    BE->>DB: Insert Prescription document
    DB-->>BE: prescription_id
    BE-->>FE: 200 OK {prescription_id, parsed_data}
    FE-->>Owner: Display structured prescription info
```

---

## 4. Data Flow & Persistence

### 4.1 MongoDB Collections (Database: `MSM`)

| Collection | Key Fields | Written by | Read by |
|---|---|---|---|
| `User` | `email`, `password_hash`, `username`, `registration_mode`, `profile_image` | `/user/signup`, `/google/callback` | `/user/login` |
| `Medicine` | `product_name`, `salt_composition`, `product_price`, `image_url`, `medicine_desc`, `side_effects`, `drug_interactions` | `/product` POST, bill-scanner save, enrichment service | `/medicine/search`, `/products` GET |
| `Stock` | `medicine_id`, `batch_no`, `mfg_date`, `exp_date`, `mrp`, `quantity`, `bill_id`, `created_at` | `/stock` POST, bill-scanner save | `/stock` GET, `/sales` POST |
| `Bills` | `bill_details`, `extracted_products[]`, `bill_date`, `created_at` | `/bill-scanner/upload` | `/bill-scanner/bills` |
| `Customers` | `customer_name`, `customer_number`, `customer_email`, `customer_address`, `shop_owner` | `/customers` POST | `/customers` GET |
| `Sales` | `shop_owner`, `customer_id`, `medicines[]` (stock_id + qty), `subtotal`, `discount`, `total_amount`, `created_at` | `/sales` POST | `/sales` GET |
| `Prescriptions` | `hospital_info`, `doctor_info`, `patient_info`, `medications[]`, `additional_notes`, `image_url` | `/prescription/upload` | `/prescription/<id>` |

### 4.2 File / Image Storage (Cloudinary)

All binary assets (bill images, prescription scans, product photos, user avatars) are uploaded to **Cloudinary**. Only the returned `secure_url` is stored in MongoDB; the Flask server never persists binary data to disk.

```
Client
  └─► Flask (receives multipart/form-data)
        └─► Cloudinary SDK (uploads bytes)
              └─► Returns { secure_url }
                    └─► MongoDB (stores URL string)
```

### 4.3 Session / Caching

- **Sessions** are stored server-side in Flask's signed-cookie session (no Redis or DB-backed session store).
- Session lifetime: **24 hours** (`PERMANENT_SESSION_LIFETIME = 86400`).
- There is **no application-level cache** (e.g. Redis). MongoDB query results are returned directly.

---

## 5. External Integrations

| Service | Role | Protocol / SDK | Auth |
|---|---|---|---|
| **MongoDB Atlas** | Primary database | PyMongo (TCP/TLS) | Connection string with username/password |
| **Cloudinary** | Image CDN & storage | `cloudinary` Python SDK | API Key + API Secret + Cloud Name |
| **Together AI** | LLM inference (OCR of bills/prescriptions, medicine enrichment) | HTTPS REST (`together` SDK) | Bearer API Key |
| **Google OAuth 2.0** | Social sign-in | Authlib + HTTPS redirect flow | Client ID + Client Secret |
| **Render.com** | PaaS hosting for Flask backend | — | Git-based deploy; self-ping keep-alive |

---

## 6. Deployment & Runtime Assumptions

### 6.1 Local Development

```
# Start both servers (Linux/Mac)
bash start_dev.sh

# Or Windows
run_dev.bat
```

- **Backend** runs on `http://localhost:5000` (Flask dev server or Gunicorn).
- **Frontend** runs on `http://localhost:5173` (Vite HMR).
- CORS is pre-configured to allow requests from `localhost:5173`.

### 6.2 Production (Render.com)

```mermaid
flowchart LR
    GH["GitHub\nmain branch"] -- "push" --> Render["Render.com\nWeb Service"]
    Render -- "gunicorn app:app" --> Flask["Flask app\n(PORT from env)"]
    Flask -- "self-ping / 5 min" --> Flask
    Flask --> Atlas[("MongoDB Atlas")]
    Flask --> Cloudinary["Cloudinary CDN"]
    Flask --> TogetherAI["Together AI API"]
```

- Render sets `PORT`, `RENDER`, and `RENDER_EXTERNAL_HOSTNAME` automatically.
- A background **keep-alive thread** pings `https://<hostname>/` every 5 minutes to prevent the free-tier service from spinning down.
- Debug mode is **off** in production (`FLASK_ENV != development`).
- Static frontend assets must be deployed separately (e.g. Netlify, Vercel, or served via another Render static site).

---

## 7. Key Configuration / Environment Variables

All secrets are loaded from `.env` files (never committed). Copy the relevant template and fill in real values before running.

### Backend (`service/.env` or root `.env`)

| Variable | Purpose | Example / Default |
|---|---|---|
| `SECRET_KEY` | Flask session signing key | `change-me-in-prod` |
| `MONGODB_URI` | MongoDB Atlas connection string | `mongodb+srv://user:pass@cluster/` |
| `CLOUDINARY_CLOUD_NAME` | Cloudinary account identifier | `my-cloud` |
| `CLOUDINARY_API_KEY` | Cloudinary API key | `123456789` |
| `CLOUDINARY_API_SECRET` | Cloudinary API secret | `abc123…` |
| `TOGETHER_API_KEY` | Together AI inference API key | `abc123…` |
| `GOOGLE_CLIENT_ID` | Google OAuth app client ID | `12345.apps.googleusercontent.com` |
| `GOOGLE_CLIENT_SECRET` | Google OAuth app client secret | `GOCSPX-…` |
| `PORT` | HTTP port for Flask (set by Render) | `5000` |
| `FLASK_ENV` | `development` enables debug mode | `production` |
| `RENDER` | Non-empty on Render, enables keep-alive | *(set by Render)* |
| `RENDER_EXTERNAL_HOSTNAME` | Public hostname for self-ping | *(set by Render)* |
| `FRONTEND_URL` | Allowed CORS origin | `http://localhost:5173` |

### Frontend (`Frontend/.env`)

| Variable | Purpose | Example |
|---|---|---|
| `VITE_API_URL` | Base URL of the Flask backend | `http://localhost:5000` |
| `FRONT_URL` | Frontend base URL (for OAuth redirect) | `http://localhost:5173` |
