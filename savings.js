import { Keypair, Connection, VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";
import { log } from "./logger.js";
import { config } from "./config.js";

const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SOL_MINT  = "So11111111111111111111111111111111111111112";
const SOL_REINVEST_PCT = 1.0; // 100% of profit → SOL

function getWallet() {
  const key = process.env.WALLET_PRIVATE_KEY;
  if (!key) throw new Error("WALLET_PRIVATE_KEY not set");
  return Keypair.fromSecretKey(bs58.decode(key));
}

function getConnection() {
  return new Connection(config.rpcUrl, "confirmed");
}

export async function handlePostClose({ pnl_usd, position }) {
  if (pnl_usd <= 0) return;

  const swapUsd = pnl_usd * SOL_REINVEST_PCT;
  const swapUsdc = Math.floor(swapUsd * 1_000_000); // USDC has 6 decimals

  if (swapUsdc < 100_000) {
    log("savings", `Skipping SOL reinvest — profit too small ($${swapUsd.toFixed(2)})`);
    return;
  }

  log("savings", `Profitable close on ${position.slice(0, 8)} — swapping $${swapUsd.toFixed(2)} USDC → SOL (full profit)`);

  try {
    const wallet = getWallet();
    const connection = getConnection();

    // Get Jupiter quote
    const quoteRes = await fetch(
      `https://api.jup.ag/swap/v2/quote?inputMint=${USDC_MINT}&outputMint=${SOL_MINT}&amount=${swapUsdc}&slippageBps=50`
    );
    const quote = await quoteRes.json();
    if (!quote.outAmount) throw new Error(`Bad quote: ${JSON.stringify(quote)}`);

    log("savings", `Quote: $${swapUsd.toFixed(2)} USDC → ${(quote.outAmount / 1e9).toFixed(4)} SOL`);

    // Get swap transaction
    const swapRes = await fetch("https://api.jup.ag/swap/v2/swap", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        quoteResponse: quote,
        userPublicKey: wallet.publicKey.toString(),
        wrapAndUnwrapSol: true,
      }),
    });
    const { swapTransaction } = await swapRes.json();
    if (!swapTransaction) throw new Error("No swap transaction returned");

    // Sign and send
    const tx = VersionedTransaction.deserialize(Buffer.from(swapTransaction, "base64"));
    tx.sign([wallet]);
    const sig = await connection.sendRawTransaction(tx.serialize(), { skipPreflight: false });
    await connection.confirmTransaction(sig, "confirmed");

    log("savings", `SOL reinvest confirmed ✅ tx: ${sig}`);
  } catch (e) {
    log("savings_error", `SOL reinvest failed: ${e.message}`);
  }
}
