# Tara AI - Project Overview

This project is a sophisticated, AI-powered personal finance and investment research assistant named **Tara AI**, originally built for a Provue engineering assignment. 

Here is a detailed, end-to-end breakdown of exactly how it works, what technologies it uses, and how it is structured.

## 1. Purpose and Core Philosophy
Tara AI's primary goal is to answer natural-language questions about a user's personal spending patterns and investment portfolios (e.g., *"How much did I spend on food last month?"* or *"What is my realized return on the tech fund?"*).

A core requirement of this project is **strict grounding and zero hallucination**. Because it deals with financial data, the LLM is explicitly instructed to *never* guess numbers. Every single numerical answer must be deterministically retrieved or calculated by hitting a real PostgreSQL database through specialized tools. 

## 2. Technology Stack
*   **Orchestration / Agent Framework**: Mastra SDK (TypeScript)
*   **Backend Server**: Node.js with Express 5
*   **Database**: PostgreSQL (interacted with via the `pg` package)
*   **LLMs**: Groq (using models like `meta-llama/llama-4-scout-17b-16e-instruct` or `llama-3.1-8b-instant`), with a local Ollama fallback strategy.
*   **Frontend**: A React application built with Vite (located in the `frontend/` directory).

## 3. Database Architecture
The PostgreSQL database is heavily normalized to answer financial queries efficiently:
*   `transactions`: Stores everyday spending. Includes `id`, `date`, `merchant`, `category`, `amount`, and `memo`.
*   `funds`: Stores mutual fund master data (`id`, `name`, `category`).
*   `fund_nav_history`: A time-series table tracking the historical Net Asset Value (NAV) of funds on given dates.
*   `holdings`: Represents what the user currently owns (`fund_id`, `units`, `purchase_date`, `purchase_nav`).

## 4. The "Tools" (Agentic Capabilities)
Instead of giving the LLM dozens of narrow tools, the project gives the agent two highly expressive, synchronous tools to save context tokens and improve accuracy.

1.  **`queryTransactions`**:
    *   Handles spending questions. It constructs dynamic SQL queries to filter by date, fuzzy-matched merchant names, and categories.
    *   **Spend vs. Net Spend**: It explicitly separates `spend` (only money going out) from `net_spend` (money going out *minus* refunds/money coming back in).
    *   **Transfers**: By default, self-transfers (category = 'transfer') are excluded so they don't skew spending reports.
    *   **Subscriptions Hack**: To avoid LLM schema validation issues when users ask about "subscriptions" without providing dates, the tool forces a hardcoded date range (2020-2026) and searches specifically for known merchants like Netflix or Spotify.

2.  **`analyzeInvestments`**:
    *   **Fund Period Return**: Calculates the general market performance of a fund over a date range (`((End_NAV - Start_NAV) / Start_NAV) * 100`).
    *   **Realised Return**: Calculates the user's *actual personal profit* based on what they bought, when they bought it, and how many units they hold (`(Current_NAV - Purchase_NAV) * Units`).

## 5. Server and API Design
The backend is an Express API exposing a few key endpoints:
*   `POST /ask`: The primary endpoint. It takes a `{ "question": "..." }` payload, passes it to the Mastra Agent, and returns the LLM's answer. It has built-in resilience, retrying up to 3 times if the LLM hallucinates a tool call or hits a rate limit. It also features a custom logging system that records request latency, the specific tools called, and which database tables were read.
*   `GET /health`: Runs a database readiness check, verifying connections and returning row counts for the core tables.
*   `GET /jobs/:id`: Part of an asynchronous worker setup. For exceptionally heavy database calculations, the system can spin up a background job, return a `job_id` immediately, and allow the client to poll this endpoint for completion.

## 6. The Agent Configuration
The actual agent has a very strict system prompt. It enforces rules like:
*   "Every number must come from a tool call."
*   "Distinguish 'spend' from 'net_spend'."
*   "If no data exists, say so."
*   "Format currency to 2 decimals."
*   "If the user asks for a chart, output the data strictly as a clean Markdown table."

## 7. Evaluation & Scripts
*   **Data Ingestion (`scripts/ingest.ts`)**: A script designed to wipe the database and freshly populate it using sample JSON data located in the `data/` folder.
*   **Evaluation Suite (`scripts/eval.ts`)**: A programmed suite of 12 specific questions designed to rigorously test the LLM. It verifies if the agent correctly handles refunds, aliases, transfers, "no-data" scenarios, and accurately calculates investment returns, measuring latency along the way.

## In Summary
This project is an excellent example of an **Agentic RAG / Tool-Calling architecture** applied to finance. It doesn't rely on the LLM's internal knowledge; it simply uses the LLM to parse user intent, map that intent to strict SQL queries via tools, and then format the exact database outputs into a conversational response.
