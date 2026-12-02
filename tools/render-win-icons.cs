// Build-time Windows icon renderer for Course Pilot.
// Compiled and executed only during release packaging (never shipped to end users).
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;

public static class CoursePilotIconRenderer {
    public static int Main(string[] args) {
        if (args.Length < 2 || args[0] != "--output-dir") {
            Console.Error.WriteLine("Usage: render-win-icons.exe --output-dir <directory>");
            return 2;
        }
        string outDir = args[1];
        Directory.CreateDirectory(outDir);

        Color brandBlue = Color.FromArgb(2, 72, 157);
        // Application executable icon (PNG frames including 256x256 for Windows Explorer / resedit).
        WritePngIco(
            Path.Combine(outDir, "app.ico"),
            new int[] { 16, 32, 48, 256 },
            true,
            brandBlue
        );
        // System tray icons (32bpp DIB frames for universal .NET Framework System.Drawing.Icon support).
        WriteDibIco(
            Path.Combine(outDir, "tray-light.ico"),
            new int[] { 16, 20, 24, 32, 48 },
            false,
            brandBlue
        );
        WriteDibIco(
            Path.Combine(outDir, "tray-dark.ico"),
            new int[] { 16, 20, 24, 32, 48 },
            false,
            Color.White
        );
        return 0;
    }

    static GraphicsPath BuildBrandPath(float scale, float offsetX, float offsetY) {
        var path = new GraphicsPath(FillMode.Winding);

        // Path 1 from src/web/static/favicon.svg (viewBox 0 0 140 140)
        path.StartFigure();
        float x = 86.753906f, y = 25.230469f;
        AddCubic(path, ref x, ref y, 86.753906f, 25.230469f, 84.464844f, 22.691406f, 81.4375f, 22.691406f, scale, offsetX, offsetY);
        AddCubic(path, ref x, ref y, 81.4375f, 22.691406f, 74.816406f, 22.691406f, 70.316406f, 37.027344f, scale, offsetX, offsetY);
        AddCubic(path, ref x, ref y, 70.316406f, 37.027344f, 66.472656f, 49.558594f, 66.472656f, 68.15625f, scale, offsetX, offsetY);
        AddCubic(path, ref x, ref y, 66.472656f, 68.15625f, 66.472656f, 85.6875f, 70.070312f, 98.054688f, scale, offsetX, offsetY);
        AddCubic(path, ref x, ref y, 70.070312f, 98.054688f, 73.667969f, 110.589844f, 78.902344f, 110.589844f, scale, offsetX, offsetY);
        AddCubic(path, ref x, ref y, 78.902344f, 110.589844f, 82.582031f, 110.589844f, 85.691406f, 103.707031f, scale, offsetX, offsetY);
        AddCubic(path, ref x, ref y, 85.691406f, 103.707031f, 88.796875f, 96.828125f, 90.105469f, 85.605469f, scale, offsetX, offsetY);
        AddLine(path, ref x, ref y, 99.921875f, 83.144531f, scale, offsetX, offsetY);
        AddCubic(path, ref x, ref y, 99.921875f, 83.144531f, 97.386719f, 104.035156f, 89.535156f, 117.550781f, scale, offsetX, offsetY);
        AddCubic(path, ref x, ref y, 89.535156f, 117.550781f, 81.4375f, 131.152344f, 71.214844f, 131.152344f, scale, offsetX, offsetY);
        AddCubic(path, ref x, ref y, 71.214844f, 131.152344f, 58.949219f, 131.152344f, 50.28125f, 112.71875f, scale, offsetX, offsetY);
        AddCubic(path, ref x, ref y, 50.28125f, 112.71875f, 41.613281f, 94.289062f, 41.613281f, 68.15625f, scale, offsetX, offsetY);
        AddCubic(path, ref x, ref y, 41.613281f, 68.15625f, 41.613281f, 42.023438f, 50.28125f, 23.429688f, scale, offsetX, offsetY);
        AddCubic(path, ref x, ref y, 50.28125f, 23.429688f, 58.949219f, 4.914062f, 71.214844f, 4.914062f, scale, offsetX, offsetY);
        AddCubic(path, ref x, ref y, 71.214844f, 4.914062f, 83.484375f, 4.914062f, 92.234375f, 23.753906f, scale, offsetX, offsetY);
        AddLine(path, ref x, ref y, 86.753906f, 25.230469f, scale, offsetX, offsetY);
        path.CloseFigure();

        // Path 2 from src/web/static/favicon.svg
        path.StartFigure();
        x = 121.265625f; y = 50.378906f;
        AddCubic(path, ref x, ref y, 121.265625f, 50.378906f, 104.335938f, 64.386719f, 77.351562f, 71.1875f, scale, offsetX, offsetY);
        AddCubic(path, ref x, ref y, 77.351562f, 71.1875f, 50.28125f, 77.902344f, 28.773438f, 73.480469f, scale, offsetX, offsetY);
        AddCubic(path, ref x, ref y, 28.773438f, 73.480469f, 7.265625f, 68.894531f, 4.078125f, 55.703125f, scale, offsetX, offsetY);
        AddCubic(path, ref x, ref y, 4.078125f, 55.703125f, 1.378906f, 44.726562f, 13.234375f, 32.601562f, scale, offsetX, offsetY);
        AddCubic(path, ref x, ref y, 13.234375f, 32.601562f, 24.929688f, 20.5625f, 45.945312f, 12.53125f, scale, offsetX, offsetY);
        AddLine(path, ref x, ref y, 47.335938f, 17.9375f, scale, offsetX, offsetY);
        AddCubic(path, ref x, ref y, 47.335938f, 17.9375f, 35.070312f, 23.183594f, 28.28125f, 29.816406f, scale, offsetX, offsetY);
        AddCubic(path, ref x, ref y, 28.28125f, 29.816406f, 21.332031f, 36.78125f, 22.886719f, 42.761719f, scale, offsetX, offsetY);
        AddCubic(path, ref x, ref y, 22.886719f, 42.761719f, 24.929688f, 50.378906f, 39.324219f, 52.671875f, scale, offsetX, offsetY);
        AddCubic(path, ref x, ref y, 39.324219f, 52.671875f, 53.632812f, 54.882812f, 72.199219f, 50.296875f, scale, offsetX, offsetY);
        AddCubic(path, ref x, ref y, 72.199219f, 50.296875f, 90.597656f, 45.710938f, 102.375f, 36.945312f, scale, offsetX, offsetY);
        AddCubic(path, ref x, ref y, 102.375f, 36.945312f, 113.984375f, 28.097656f, 112.023438f, 20.398438f, scale, offsetX, offsetY);
        AddCubic(path, ref x, ref y, 112.023438f, 20.398438f, 110.386719f, 13.761719f, 98.613281f, 10.894531f, scale, offsetX, offsetY);
        AddLine(path, ref x, ref y, 96.8125f, 3.847656f, scale, offsetX, offsetY);
        AddCubic(path, ref x, ref y, 96.8125f, 3.847656f, 112.105469f, 4.421875f, 122.246094f, 9.5f, scale, offsetX, offsetY);
        AddCubic(path, ref x, ref y, 122.246094f, 9.5f, 132.632812f, 14.582031f, 134.757812f, 23.183594f, scale, offsetX, offsetY);
        AddCubic(path, ref x, ref y, 134.757812f, 23.183594f, 138.109375f, 36.289062f, 121.265625f, 50.378906f, scale, offsetX, offsetY);
        path.CloseFigure();

        return path;
    }

    static void AddCubic(GraphicsPath path, ref float x, ref float y,
        float x1, float y1, float x2, float y2, float x3, float y3,
        float s, float ox, float oy) {
        path.AddBezier(
            x * s + ox, y * s + oy,
            x1 * s + ox, y1 * s + oy,
            x2 * s + ox, y2 * s + oy,
            x3 * s + ox, y3 * s + oy);
        x = x3; y = y3;
    }

    static void AddLine(GraphicsPath path, ref float x, ref float y,
        float x1, float y1, float s, float ox, float oy) {
        path.AddLine(x * s + ox, y * s + oy, x1 * s + ox, y1 * s + oy);
        x = x1; y = y1;
    }

    static GraphicsPath RoundedRect(float x, float y, float w, float h, float r) {
        float d = r * 2f;
        var p = new GraphicsPath();
        p.AddArc(x, y, d, d, 180, 90);
        p.AddArc(x + w - d, y, d, d, 270, 90);
        p.AddArc(x + w - d, y + h - d, d, d, 0, 90);
        p.AddArc(x, y + h - d, d, d, 90, 90);
        p.CloseFigure();
        return p;
    }

    static Bitmap RenderBitmap(int size, bool withCard, Color foreground) {
        var bmp = new Bitmap(size, size, PixelFormat.Format32bppArgb);
        using (var g = Graphics.FromImage(bmp)) {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.Clear(Color.Transparent);
            float pad = withCard ? size * 0.14f : size * 0.04f;
            if (withCard) {
                float margin = size * 0.04f;
                float cardSize = size - margin * 2f;
                using (var card = RoundedRect(margin, margin, cardSize, cardSize, cardSize * 0.22f))
                using (var bg = new SolidBrush(Color.White))
                using (var border = new Pen(Color.FromArgb(40, 2, 72, 157), Math.Max(1f, size * 0.02f))) {
                    g.FillPath(bg, card);
                    g.DrawPath(border, card);
                }
            }
            float inner = size - pad * 2f;
            float scale = inner / 140f;
            using (var brand = BuildBrandPath(scale, pad, pad))
            using (var brush = new SolidBrush(foreground)) {
                g.FillPath(brush, brand);
            }
        }
        return bmp;
    }

    static byte[] EncodeDibFrame(Bitmap bmp) {
        int w = bmp.Width;
        int h = bmp.Height;
        var rect = new Rectangle(0, 0, w, h);
        var data = bmp.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
        byte[] src = new byte[Math.Abs(data.Stride) * h];
        try {
            Marshal.Copy(data.Scan0, src, 0, src.Length);
        } finally {
            bmp.UnlockBits(data);
        }

        int stride = Math.Abs(data.Stride);
        int maskRowBytes = ((w + 31) / 32) * 4;
        int xorBytes = w * h * 4;
        int andBytes = maskRowBytes * h;

        using (var ms = new MemoryStream(40 + xorBytes + andBytes))
        using (var bw = new BinaryWriter(ms)) {
            // BITMAPINFOHEADER (40 bytes)
            bw.Write((uint)40);
            bw.Write(w);
            bw.Write(h * 2); // XOR + AND masks combined height
            bw.Write((ushort)1);
            bw.Write((ushort)32);
            bw.Write((uint)0); // BI_RGB
            bw.Write((uint)(xorBytes + andBytes));
            bw.Write(0);
            bw.Write(0);
            bw.Write((uint)0);
            bw.Write((uint)0);

            // XOR bitmap: bottom-up BGRA
            for (int row = h - 1; row >= 0; row--) {
                bw.Write(src, row * stride, w * 4);
            }

            // AND mask: bottom-up 1bpp (1 = transparent where alpha == 0)
            byte[] maskRow = new byte[maskRowBytes];
            for (int row = h - 1; row >= 0; row--) {
                Array.Clear(maskRow, 0, maskRow.Length);
                int rowOffset = row * stride;
                for (int col = 0; col < w; col++) {
                    byte alpha = src[rowOffset + col * 4 + 3];
                    if (alpha == 0) {
                        maskRow[col >> 3] |= (byte)(0x80 >> (col & 7));
                    }
                }
                bw.Write(maskRow);
            }

            return ms.ToArray();
        }
    }

    static void WritePngIco(string outputPath, int[] sizes, bool withCard, Color foreground) {
        var images = new List<byte[]>();
        foreach (int sz in sizes) {
            using (var bmp = RenderBitmap(sz, withCard, foreground))
            using (var ms = new MemoryStream()) {
                bmp.Save(ms, ImageFormat.Png);
                images.Add(ms.ToArray());
            }
        }
        WriteIcoFile(outputPath, sizes, images);
    }

    static void WriteDibIco(string outputPath, int[] sizes, bool withCard, Color foreground) {
        var images = new List<byte[]>();
        foreach (int sz in sizes) {
            using (var bmp = RenderBitmap(sz, withCard, foreground)) {
                images.Add(EncodeDibFrame(bmp));
            }
        }
        WriteIcoFile(outputPath, sizes, images);
    }

    static void WriteIcoFile(string outputPath, int[] sizes, List<byte[]> images) {
        string dir = Path.GetDirectoryName(Path.GetFullPath(outputPath));
        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
        using (var fs = new FileStream(outputPath, FileMode.Create, FileAccess.Write))
        using (var bw = new BinaryWriter(fs)) {
            bw.Write((ushort)0);
            bw.Write((ushort)1);
            bw.Write((ushort)sizes.Length);
            int offset = 6 + sizes.Length * 16;
            for (int i = 0; i < sizes.Length; i++) {
                int sz = sizes[i];
                bw.Write((byte)(sz >= 256 ? 0 : sz));
                bw.Write((byte)(sz >= 256 ? 0 : sz));
                bw.Write((byte)0);
                bw.Write((byte)0);
                bw.Write((ushort)1);
                bw.Write((ushort)32);
                bw.Write((uint)images[i].Length);
                bw.Write((uint)offset);
                offset += images[i].Length;
            }
            for (int i = 0; i < images.Count; i++) {
                bw.Write(images[i]);
            }
        }
    }
}
