// GET /api/template - download a sample workbook to try the app with.
import * as XLSX from "xlsx";

export function GET() {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
    ["Guest ID", "Name", "Email", "VIP"],
    ["G001", "Ananya Rao", "ananya@example.com", "Yes"],
    ["G002", "Rohit Mehta", "rohit@example.com", "No"],
    ["G003", "Kavya Iyer", "kavya@example.com", "No"],
    ["G004", "Vikram Shah", "vikram@example.com", "Yes"],
    ["G005", "Neha Kulkarni", "neha@example.com", "No"],
    ["G006", "Arjun Desai", "arjun@example.com", "No"],
    ["G007", "Priya Nair", "priya@example.com", "No"],
  ]), "Guests");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
    ["Event ID", "Event Name", "Venue Capacity", "Host Email", "Reminder After Minutes", "RSVP Window Minutes"],
    ["EV-01", "Client Dinner at The Courtyard", 6, "host@example.com", 30, 90],
  ]), "Event");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
    ["Guest ID", "Minute", "Reply Text"],
    ["G002", 5, "Yes, will bring my wife. She's vegetarian."],
    ["G001", 12, "Count me in! I'm Jain."],
    ["G003", 20, "Maybe, let me check my calendar"],
    ["G003", 50, "Sorry, still not sure"],
    ["G005", 25, "Can't make it, sorry"],
    ["G006", 40, "Coming, bringing my two kids"],
    ["G007", 45, "Please stop emailing me"],
  ]), "Replies");
  const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  return new Response(buf, {
    headers: {
      "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "content-disposition": 'attachment; filename="basil-brass-sample-EV-01.xlsx"',
    },
  });
}
