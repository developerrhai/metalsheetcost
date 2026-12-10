# RHAITech Metal Cost Estimator

Upload a 3D model (STP / STEP, single part or assembly) or a drawing (PNG, JPG, WEBP or PDF),
check the values, get an itemised cost. A 3D model is measured by `src/geometry.js` (no AI).
Gemini reads 2D drawings. `src/costing.js` calculates the price from the rate card.

## 3D models and assemblies

- Size, volume, holes, sheet thickness, bends and cut length are measured from the solid.
- The flat size of a bent part is an estimate. Sharp-corner bends (no radius) are not counted.
- Material is not in the file, so the user chooses it.
- An assembly becomes a parts list: made parts, bought-out parts, fitting, welding and finishing.
- Limit 8 MB per STEP file: reading a 10 MB model needs about 700 MB of server memory.

## Run locally

    npm install
    npm start        # or start.bat

Open http://127.0.0.1:5020 and enter `APP_PASSWORD` from `.env`.

## Settings

Copy `.env.example` to `.env`. Never commit `.env`.
Rates saved from the screen go to `data/rates.json` (also not committed).

## Test

    npm test                      # no API calls
    npm run read-samples          # sends drawings in samples/ to Gemini (uses the API key)

## Deploy

- Frontend: Vercel serves `public/` and forwards `/api/*` to the backend (`vercel.json`). Push to `main`.
- Backend: run `deploy_to_ec2.ps1` (kept only on the developer's computer). It uploads the code and `.env`
  and restarts PM2. `nginx-metalcost.location` is the nginx block for the API.

## How it learns

No model is trained. The app uses your own records:

- A drawing you already checked is filled with your confirmed values, without calling the AI.
- Corrections and notes from checked quotes are sent to Gemini with each new drawing.
- Retrieval (RAG): every drawing is turned into a vector (`gemini-embedding-2`). For a new drawing, up to 3
  similar checked drawings are found and their confirmed values are sent to Gemini with it.
- Every raw AI answer, with the context sent, is kept in the `ai_log` table.
- After 3 actual prices for a process, estimates also show a calibrated price.
- Similar past parts (same material, process and close weight) are shown beside the price.

Records live in `data/` on the server (`app.db` and `drawings/`). Back that folder up.

## Cost sheet tab

`#costsheet` makes the part-by-part cost breakup a customer asks for (raw material with scrap, process per
operation, assembly labour, powder coating, then margins). Upload drawings (PDF / image, read by Gemini as a
first draft) or an old `.xlsx` cost sheet (read exactly, no AI), edit, save, and download as Excel.
The formulas are in `src/costsheet.js`. Customer files stay out of Git (`client-samples/`).

The Excel download copies the customer's own layout (summary sheet plus one sheet per part, with live formulas)
from the last matching sheet uploaded, kept on the server as `data/template.xlsx` (`src/customerformat.js`).
