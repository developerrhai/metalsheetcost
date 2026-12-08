# RHAITech Metal Cost Estimator

Upload a drawing (PNG, JPG, WEBP or PDF), check what the AI read, get an itemised cost.
Gemini reads the drawing. `src/costing.js` calculates the price from the rate card.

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
- After 3 actual prices for a process, estimates also show a calibrated price.
- Similar past parts (same material, process and close weight) are shown beside the price.

Records live in `data/` on the server (`app.db` and `drawings/`). Back that folder up.
