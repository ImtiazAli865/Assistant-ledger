import "dotenv/config";

const { NOTION_TOKEN, NOTION_DATABASE_ID } = process.env;

const res = await fetch(`https://api.notion.com/v1/databases/${NOTION_DATABASE_ID}`, {
  headers: {
    Authorization: `Bearer ${NOTION_TOKEN}`,
    "Notion-Version": "2022-06-28",
  },
});

const data = await res.json();

if (!res.ok) {
  console.error("Notion API error:", JSON.stringify(data, null, 2));
  process.exit(1);
}

console.log("Database title:", data.title?.[0]?.plain_text);
console.log("\nProperties:");
for (const [name, prop] of Object.entries(data.properties)) {
  console.log(`- ${name} (${prop.type})`);
}
