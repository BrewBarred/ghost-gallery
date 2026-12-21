#!/usr/bin/env python3
"""Generate test photos for the unit and end-to-end tests (no real personal photos needed).

usage: python3 test/make-fixtures.py <out_dir>
Needs: Pillow, piexif, pillow-heif, ffmpeg on PATH.
"""
import io, os, struct, subprocess, sys
import piexif
from PIL import Image, ImageDraw
import pillow_heif

pillow_heif.register_heif_opener()
OUT = sys.argv[1]
os.makedirs(OUT, exist_ok=True)


def scene(w, h, seed=0):
    """A colourful picture with shapes and text-like stripes, so edits and crops are visible."""
    im = Image.new('RGB', (w, h))
    px = im.load()
    for y in range(h):
        for x in range(w):
            px[x, y] = ((x * 255) // w, (y * 255) // h, ((x + y + seed * 40) * 255) // (w + h) % 256)
    d = ImageDraw.Draw(im)
    d.ellipse((w * 0.1, h * 0.15, w * 0.45, h * 0.75), fill=(250, 220, 40), outline=(0, 0, 0), width=max(2, w // 200))
    d.rectangle((w * 0.55, h * 0.2, w * 0.9, h * 0.6), fill=(30, 90 + seed * 30 % 160, 200))
    d.polygon([(w * 0.5, h * 0.95), (w * 0.62, h * 0.7), (w * 0.74, h * 0.95)], fill=(200, 30, 60))
    for i in range(10):
        d.line((w * 0.05, h * (0.82 + i * 0.012), w * 0.45, h * (0.82 + i * 0.012)), fill=(10, 10, 10), width=1)
    d.text((w * 0.58, h * 0.65), 'GHOST %d' % seed, fill=(255, 255, 255))
    return im


def exif_bytes(orientation=1, gps=True, when='2024:05:06 07:08:09', make='samsung', model='SM-S918B', thumb=True, im=None):
    zeroth = {piexif.ImageIFD.Make: make, piexif.ImageIFD.Model: model, piexif.ImageIFD.Orientation: orientation,
              piexif.ImageIFD.Software: 'S918BXXU1AWBD', piexif.ImageIFD.DateTime: when, piexif.ImageIFD.Artist: 'Test Person'}
    exif = {piexif.ExifIFD.DateTimeOriginal: when, piexif.ExifIFD.DateTimeDigitized: when, piexif.ExifIFD.OffsetTimeOriginal: '+12:00',
            piexif.ExifIFD.ExposureTime: (1, 120), piexif.ExifIFD.FNumber: (18, 10), piexif.ExifIFD.ISOSpeedRatings: 50,
            piexif.ExifIFD.FocalLength: (630, 100), piexif.ExifIFD.BodySerialNumber: 'R5CW1234567',
            piexif.ExifIFD.MakerNote: b'SAMSUNG\x00' + bytes(range(40)), piexif.ExifIFD.PixelXDimension: 0, piexif.ExifIFD.PixelYDimension: 0}
    gps_ifd = {}
    if gps:
        gps_ifd = {piexif.GPSIFD.GPSVersionID: (2, 3, 0, 0), piexif.GPSIFD.GPSLatitudeRef: 'S', piexif.GPSIFD.GPSLatitude: ((36, 1), (50, 1), (3000, 100)),
                   piexif.GPSIFD.GPSLongitudeRef: 'E', piexif.GPSIFD.GPSLongitude: ((174, 1), (45, 1), (3600, 100)),
                   piexif.GPSIFD.GPSAltitudeRef: 0, piexif.GPSIFD.GPSAltitude: (52, 1), piexif.GPSIFD.GPSDateStamp: '2024:05:05',
                   piexif.GPSIFD.GPSTimeStamp: ((19, 1), (8, 1), (9, 1))}
    d = {'0th': zeroth, 'Exif': exif, 'GPS': gps_ifd, '1st': {}, 'thumbnail': None}
    if thumb and im is not None:
        t = im.copy(); t.thumbnail((160, 120))
        b = io.BytesIO(); t.save(b, 'JPEG', quality=70)
        d['thumbnail'] = b.getvalue()
        d['1st'] = {piexif.ImageIFD.Compression: 6}
    return piexif.dump(d)


def jpeg(im, exif=None, quality=90, progressive=False):
    b = io.BytesIO()
    kw = {'quality': quality, 'progressive': progressive}
    if exif: kw['exif'] = exif
    im.save(b, 'JPEG', **kw)
    return b.getvalue()


def insert_segment(jpg, seg, after_exif=True):
    """Insert a raw APPn segment after the APP1 Exif segment (or after SOI)."""
    p = 2
    if after_exif:
        while jpg[p] == 0xFF and jpg[p + 1] in (0xE0, 0xE1):
            p += 2 + struct.unpack('>H', jpg[p + 2:p + 4])[0]
    return jpg[:p] + seg + jpg[p:]


def app1_xmp(xml):
    payload = b'http://ns.adobe.com/xap/1.0/\x00' + xml.encode('utf-8')
    return b'\xFF\xE1' + struct.pack('>H', len(payload) + 2) + payload


def mp4(path, seconds=1, size='320x240'):
    subprocess.run(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', f'testsrc2=size={size}:rate=15:duration={seconds}',
                    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', path], check=True)
    return open(path, 'rb').read()


def sef_trailer(blocks):
    """Samsung SEF trailer: data blocks, then SEFH directory, then [dir length][SEFT]."""
    data = b''
    entries = []
    for typ, name, payload in blocks:
        nb = name.encode()
        block = struct.pack('<HHI', 0, typ, len(nb)) + nb + payload
        entries.append((typ, len(data), len(block)))
        data += block
    sefh_pos = len(data)
    d = b'SEFH' + struct.pack('<II', 106, len(entries))
    for typ, start, length in entries:
        d += struct.pack('<HHII', 0, typ, sefh_pos - start, length)
    return data + d + struct.pack('<I', len(d)) + b'SEFT'


def iptc_segment():
    def ds(rec, num, val):
        v = val.encode()
        return bytes([0x1C, rec, num]) + struct.pack('>H', len(v)) + v
    iim = ds(2, 25, 'beach') + ds(2, 25, 'holiday') + ds(2, 90, 'Auckland') + ds(2, 101, 'New Zealand') + ds(2, 55, '20240506') + ds(2, 120, 'A caption')
    res = b'8BIM' + struct.pack('>H', 0x0404) + b'\x00\x00' + struct.pack('>I', len(iim)) + iim + (b'\x00' if len(iim) % 2 else b'')
    payload = b'Photoshop 3.0\x00' + res
    return b'\xFF\xED' + struct.pack('>H', len(payload) + 2) + payload


def write(name, data):
    with open(os.path.join(OUT, name), 'wb') as f:
        f.write(data)


# 1. plain camera JPEG: EXIF with GPS, dates, maker note, embedded thumbnail, orientation 6 (stored sideways)
im = scene(640, 480, 1)
write('camera.jpg', jpeg(im, exif_bytes(orientation=6, im=im)))
# 2. JPEG with XMP (location + dates + keywords) and IPTC, orientation 1
xmp = ('<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
       '<rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:exif="http://ns.adobe.com/exif/1.0/" xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/" '
       'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:tiff="http://ns.adobe.com/tiff/1.0/" xmp:CreateDate="2023-01-02T03:04:05" xmp:Rating="4" '
       'exif:GPSLatitude="36,50.5S" exif:GPSLongitude="174,45.6E" photoshop:City="Auckland" tiff:Make="samsung">'
       '<dc:subject><rdf:Bag><rdf:li>beach</rdf:li><rdf:li>sunset</rdf:li></rdf:Bag></dc:subject>'
       '<dc:description><rdf:Alt><rdf:li xml:lang="x-default">Evening at the beach &amp; pier</rdf:li></rdf:Alt></dc:description>'
       '</rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>')
im2 = scene(800, 600, 2)
j = jpeg(im2, exif_bytes(orientation=1, im=im2, when='2023:01:02 03:04:05'))
j = insert_segment(j, app1_xmp(xmp))
j = insert_segment(j, iptc_segment())
write('xmp-iptc.jpg', j)
# 3. Google-style motion photo: XMP GCamera:MotionPhoto + Container directory, MP4 appended
video = mp4(os.path.join(OUT, '_clip.mp4'))
mxmp = ('<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
        '<rdf:Description rdf:about="" xmlns:GCamera="http://ns.google.com/photos/1.0/camera/" xmlns:Container="http://ns.google.com/photos/1.0/container/" '
        'xmlns:Item="http://ns.google.com/photos/1.0/container/item/" xmlns:exif="http://ns.adobe.com/exif/1.0/" GCamera:MotionPhoto="1" GCamera:MotionPhotoVersion="1" '
        'GCamera:MotionPhotoPresentationTimestampUs="500000" exif:GPSLatitude="36,50.5S">'
        '<Container:Directory><rdf:Seq>'
        '<rdf:li rdf:parseType="Resource"><Container:Item Item:Mime="image/jpeg" Item:Semantic="Primary" Item:Length="0" Item:Padding="0"/></rdf:li>'
        f'<rdf:li rdf:parseType="Resource"><Container:Item Item:Mime="video/mp4" Item:Semantic="MotionPhoto" Item:Length="{len(video)}"/></rdf:li>'
        '</rdf:Seq></Container:Directory></rdf:Description></rdf:RDF></x:xmpmeta>')
im3 = scene(640, 480, 3)
j = insert_segment(jpeg(im3, exif_bytes(im=im3, when='2024:02:03 04:05:06')), app1_xmp(mxmp))
write('motion-google.jpg', j + video)
# 4. Samsung motion photo: SEF trailer with MotionPhoto_Data + Image_UTC_Data
im4 = scene(640, 480, 4)
j = jpeg(im4, exif_bytes(im=im4, when='2024:03:04 05:06:07'))
write('motion-samsung.jpg', j + sef_trailer([(0x0a01, 'Image_UTC_Data', b'1709485567000'), (0x0a30, 'MotionPhoto_Data', video)]))
# 5. Samsung JPEG with a SEF trailer but no motion video (just the UTC time)
im5 = scene(640, 480, 5)
write('samsung-sef-only.jpg', jpeg(im5, exif_bytes(im=im5)) + sef_trailer([(0x0a01, 'Image_UTC_Data', b'1709485567000')]))
# 6. a JPEG that claims to be a motion photo but has no video (must stay read-only)
im6 = scene(320, 240, 6)
bad = mxmp.replace(f'Item:Length="{len(video)}"', 'Item:Length="123456"')
write('motion-broken.jpg', insert_segment(jpeg(im6, exif_bytes(im=im6)), app1_xmp(bad)))
# 7. older Google MicroVideo
im7 = scene(320, 240, 7)
mv = ('<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" '
      f'xmlns:GCamera="http://ns.google.com/photos/1.0/camera/" GCamera:MicroVideo="1" GCamera:MicroVideoVersion="1" GCamera:MicroVideoOffset="{len(video)}"/></rdf:RDF></x:xmpmeta>')
write('motion-microvideo.jpg', insert_segment(jpeg(im7, exif_bytes(im=im7)), app1_xmp(mv)) + video)
# 8. progressive JPEG without any metadata
write('plain-progressive.jpg', jpeg(scene(500, 375, 8), None, progressive=True))
# 9. PNG with eXIf + text + XMP
im9 = scene(400, 300, 9)
from PIL import PngImagePlugin
info = PngImagePlugin.PngInfo()
info.add_text('Creation Time', '2022:07:08 09:10:11')
info.add_text('Comment', 'hello png')
info.add_itxt('XML:com.adobe.xmp', xmp)
b = io.BytesIO(); im9.save(b, 'PNG', pnginfo=info, exif=exif_bytes(im=None, thumb=False, when='2022:07:08 09:10:11')); write('meta.png', b.getvalue())
# 10. WebP with EXIF + XMP
im10 = scene(400, 300, 10)
b = io.BytesIO(); im10.save(b, 'WEBP', quality=85, exif=exif_bytes(im=None, thumb=False, when='2021:01:01 01:01:01'), xmp=xmp.encode()); write('meta.webp', b.getvalue())
# 11. HEIC with EXIF (orientation 6, GPS)
im11 = scene(640, 480, 11)
b = io.BytesIO(); im11.save(b, 'HEIF', quality=70, exif=exif_bytes(orientation=6, im=None, thumb=False, when='2024:12:25 10:11:12')); write('camera.heic', b.getvalue())
# 12. a GIF and a short video
scene(200, 150, 12).save(os.path.join(OUT, 'anim.gif'))
write('clip.mp4', video)
os.remove(os.path.join(OUT, '_clip.mp4'))
# 13. bigger photos for the gallery/e2e tests (different dates, some without EXIF)
for i in range(24):
    imx = scene(1200, 900, 20 + i)
    when = '2024:%02d:%02d 12:%02d:00' % (1 + i % 12, 1 + i, i)
    write('gallery/%s/IMG_%04d.jpg' % ('2024' if i % 3 else 'trip', 1000 + i) if False else 'IMG_%04d.jpg' % (1000 + i), jpeg(imx, exif_bytes(im=imx, when=when, gps=i % 2 == 0, orientation=1)))
print('fixtures written to', OUT)
