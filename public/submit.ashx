<%@ WebHandler Language="C#" Class="SubmitHandler" %>
// Stores website enquiries on this server (no database or service needed).
//
//   POST /submit.ashx?kind=inquiry|quote|application   body: JSON object
//
// Each submission is appended to App_Data/enquiries/:
//   <kind>.jsonl           one JSON object per line (everything that was sent)
//   all-enquiries.csv      one row per enquiry, opens in Excel
// IIS never serves App_Data to visitors. Download the files from Plesk File Manager.
// The site's application pool needs write access to App_Data (Plesk: Hosting Settings >
// "Additional write/modify permissions", or grant it on the App_Data folder only).
using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Web;
using System.Web.Script.Serialization;

public class SubmitHandler : IHttpHandler
{
    private static readonly object Gate = new object();
    private static readonly string[] Kinds = { "inquiry", "quote", "application" };
    private static readonly string[] Columns =
        { "name", "email", "phone", "state", "structure", "role", "experience", "message", "routedTo", "source", "page" };
    private const int MaxBytes = 100000;

    public bool IsReusable { get { return true; } }

    public void ProcessRequest(HttpContext context)
    {
        HttpResponse response = context.Response;
        response.ContentType = "application/json";
        response.TrySkipIisCustomErrors = true;
        response.Cache.SetCacheability(HttpCacheability.NoCache);

        if (context.Request.HttpMethod != "POST") { Reply(response, 405, "POST only."); return; }

        string kind = (context.Request.QueryString["kind"] ?? "").ToLowerInvariant();
        if (Array.IndexOf(Kinds, kind) < 0) { Reply(response, 400, "Unknown submission type."); return; }
        if (context.Request.ContentLength > MaxBytes) { Reply(response, 413, "Submission too large."); return; }

        string body;
        using (StreamReader reader = new StreamReader(context.Request.InputStream, Encoding.UTF8))
        {
            body = reader.ReadToEnd();
        }

        JavaScriptSerializer json = new JavaScriptSerializer();
        Dictionary<string, object> data;
        try { data = json.Deserialize<Dictionary<string, object>>(body); }
        catch (Exception) { data = null; }
        if (data == null) { Reply(response, 400, "Invalid submission."); return; }

        data["kind"] = kind;
        data["receivedAt"] = DateTime.UtcNow.ToString("o");
        data["ip"] = context.Request.UserHostAddress;

        try
        {
            string folder = context.Server.MapPath("~/App_Data/enquiries");
            lock (Gate)
            {
                Directory.CreateDirectory(folder);
                File.AppendAllText(Path.Combine(folder, kind + ".jsonl"), json.Serialize(data) + "\n", new UTF8Encoding(false));

                string csvPath = Path.Combine(folder, "all-enquiries.csv");
                StringBuilder csv = new StringBuilder();
                if (!File.Exists(csvPath))
                {
                    csv.Append("receivedAt,kind");
                    foreach (string column in Columns) csv.Append(',').Append(column);
                    csv.Append("\r\n");
                }
                csv.Append(Cell(data["receivedAt"])).Append(',').Append(Cell(kind));
                foreach (string column in Columns)
                {
                    object value;
                    csv.Append(',').Append(Cell(data.TryGetValue(column, out value) ? value : null));
                }
                csv.Append("\r\n");
                File.AppendAllText(csvPath, csv.ToString(), Encoding.UTF8);
            }
        }
        catch (UnauthorizedAccessException) { Reply(response, 500, "Storage folder is not writable."); return; }
        catch (IOException) { Reply(response, 500, "Could not save the submission."); return; }

        response.StatusCode = 201;
        response.Write("{\"submitted\":true}");
    }

    private static void Reply(HttpResponse response, int status, string error)
    {
        response.StatusCode = status;
        response.Write(new JavaScriptSerializer().Serialize(new Dictionary<string, object> { { "error", error } }));
    }

    // One CSV cell: quoted, quotes doubled, and a leading = + - @ neutralised so a spreadsheet
    // never treats a visitor's text as a formula (plain phone numbers like +91 98843 09789 are kept).
    private static readonly System.Text.RegularExpressions.Regex PhoneLike =
        new System.Text.RegularExpressions.Regex(@"^\+?[0-9][0-9 \-]*$");

    private static string Cell(object value)
    {
        string text = value == null ? "" : Convert.ToString(value).Replace("\r", " ").Replace("\n", " ");
        if (text.Length > 0 && "=+-@".IndexOf(text[0]) >= 0 && !PhoneLike.IsMatch(text)) text = "'" + text;
        return "\"" + text.Replace("\"", "\"\"") + "\"";
    }
}
