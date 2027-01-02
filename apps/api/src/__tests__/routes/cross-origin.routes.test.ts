import bodyParser from "body-parser";
import express from "express";
import request from "supertest";
import { crossOriginPolicy } from "../../lib/cross-origin";

function appUnderTest(...allowedOrigins: Array<string>) {
  const handled = vi.fn();
  const app = express();
  app.use(crossOriginPolicy(allowedOrigins));
  app.use(bodyParser.urlencoded({ extended: true }));
  app.post("/v2/scrape", (_req, res) => {
    handled();
    res.json({ success: true });
  });
  return { app, handled };
}

const scrape = (app: express.Express, headers: Record<string, string>) =>
  request(app).post("/v2/scrape").set(headers);

describe("crossOriginPolicy", () => {
  it("lets programs through, which send no Origin", async () => {
    const { app } = appUnderTest();
    expect((await scrape(app, {})).status).toBe(200);
  });

  it("refuses web pages before the request is handled", async () => {
    const { app, handled } = appUnderTest();
    for (const Origin of [
      "https://evil.example",
      "null",
      "http://localhost:8080",
    ]) {
      const response = await scrape(app, {
        Origin,
        Host: "localhost:3002",
        "Content-Type": "application/x-www-form-urlencoded",
      });
      expect(response.status).toBe(403);
      expect(response.body.success).toBe(false);
      expect(response.headers).not.toHaveProperty(
        "access-control-allow-origin",
      );
    }
    expect(handled).not.toHaveBeenCalled();
  });

  it("refuses the preflight of a web page", async () => {
    const { app } = appUnderTest();
    const response = await request(app).options("/v2/scrape").set({
      Origin: "https://evil.example",
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "content-type",
    });
    expect(response.status).toBe(403);
    expect(response.headers).not.toHaveProperty("access-control-allow-origin");
  });

  it("accepts the API's own pages", async () => {
    const { app } = appUnderTest();
    for (const host of [
      "localhost:3002",
      "127.0.0.1:3002",
      "[::1]:3002",
      "api:3002",
    ]) {
      const headers = { Origin: `http://${host}`, Host: host };
      expect((await scrape(app, headers)).status).toBe(200);
    }
  });

  it("refuses a domain that was pointed at this server", async () => {
    const { app } = appUnderTest();
    const host = "rebound.evil.example:3002";
    const headers = { Origin: `http://${host}`, Host: host };
    expect((await scrape(app, headers)).status).toBe(403);
  });

  it("accepts the listed origins only", async () => {
    const { app } = appUnderTest("https://app.example.com/");
    const response = await scrape(app, { Origin: "https://app.example.com" });
    expect(response.status).toBe(200);
    expect(response.headers["access-control-allow-origin"]).toBe(
      "https://app.example.com",
    );
    for (const Origin of [
      "http://app.example.com",
      "https://app.example.com.evil.example",
    ]) {
      expect((await scrape(app, { Origin })).status).toBe(403);
    }
  });

  it("accepts every origin with *", async () => {
    const { app } = appUnderTest("*");
    const response = await scrape(app, { Origin: "https://any.example" });
    expect(response.status).toBe(200);
    expect(response.headers["access-control-allow-origin"]).toBe("*");
  });
});
