"""Corroborate visible pieces of one object in an explicit source-to-target hue edit."""
import re

from PIL import Image, ImageChops, ImageFilter, ImageStat


# Pillow HSV hue units. Neutrals have no observable hue transition: use the normal editor.
_HUES = {"紅":0,"红":0,"red":0,"橙":21,"orange":21,"黃":42,"黄":42,"yellow":42,
         "綠":85,"绿":85,"green":85,"青":127,"cyan":127,"藍":170,"蓝":170,"blue":170,
         "紫":195,"purple":195,"粉紅":239,"粉红":239,"pink":239}
_ZH = "|".join(sorted((s for s in _HUES if not s.isascii()),key=len,reverse=True))
_EN = "|".join(s for s in _HUES if s.isascii())
_UNCERTAIN = "Semantic matte does not corroborate the complete pinned object's colour change"


def instance_recolor(context):
    _, marks, pins = context
    if len(pins)!=1 or marks.getbbox():
        return None
    text = pins[0][1]["text"].strip().rstrip("。.!！").strip()
    match = re.fullmatch(rf"(?:把|將|将)?(?P<src>{_ZH})色?(?:的)?(?P<noun>[\u3400-\u9fff]{{1,12}}?)(?:換成|换成|改成|改為|改为|轉成|转成)"
                         rf"(?P<dst>{_ZH})色?(?:(?:的)?(?P=noun))?",text)
    if not match:
        match = re.fullmatch(rf"(?:change|turn|recolou?r) (?:the |this )?(?P<src>{_EN}) "
                             rf"(?P<noun>[a-z]+(?: [a-z]+){{0,2}}) (?:to|into) (?P<dst>{_EN})(?: (?P=noun))?",text.lower())
    if not match or re.search(r"然後|然后|先|再|並|并|及|與|与|和|又|透明|變|变|放大|縮小|缩小|\b(?:and|then|or|opaque|transparent)\b",match["noun"]):
        return None
    pair = _HUES[match["src"]],_HUES[match["dst"]]
    return (*pair,match["src"]+" "+match["noun"]) if pair[0]!=pair[1] else None


def _distance(hue, center):
    return min((hue-center)%256,(center-hue)%256)


def _intersection(*masks):
    result = masks[0]
    for m in masks[1:]:
        result = ImageChops.darker(result,m)
    return result


def _tone(channel, proposed, samples):
    """Match the material midtone, retaining source variation and black/white endpoints."""
    pivot = int(ImageStat.Stat(channel, samples).median[0])
    target = int(ImageStat.Stat(proposed, samples).median[0])
    if not 0 < pivot < 255:
        return channel
    target = min(254, max(1, pivot + max(-64, min(64, target - pivot))))
    return channel.point(lambda x: round(x * target / pivot) if x <= pivot else
                         round(target + (x - pivot) * (255 - target) / (255 - pivot)))


def contrast_key(spec):
    source, target, _ = spec
    palette = {"cyan": 127, "magenta": 212, "green": 85, "blue": 170, "red": 0, "yellow": 42}
    return max(palette.items(), key=lambda entry: min(_distance(entry[1], hue) for hue in (source, target)))


def _affinity(h, center, inner, outer):
    return h.point(lambda x: round(255 * max(0, min(1, (outer - _distance(x, center)) / (outer - inner)))))


def _towards(original, new, hue):
    return ImageChops.subtract(original.point(lambda x: _distance(x, hue)), new.point(lambda x: _distance(x, hue)))


def _mixed_key_strength(base, witness, src, key, amplitude):
    """Independent probe must move along all defining colour axes, not just warm up."""
    def primaries(hue):
        return Image.new("HSV",(1,1),(hue,255,255)).convert("RGB").getpixel((0,0))
    direction = [b-a for a,b in zip(primaries(src),primaries(key))]
    scale = max(direction)-min(direction)
    before, after = base.split()[:3], witness.split()[:3]
    axes = []
    for i in range(3):
        for j in range(3):
            if direction[i]-direction[j] < .5*scale:
                continue
            old = ImageChops.subtract(before[i],before[j],scale=2,offset=128)
            new = ImageChops.subtract(after[i],after[j],scale=2,offset=128)
            axes.append(ImageChops.subtract(new,old))
    # The signed channels above use half units. Disregard weak variation below
    # a quarter of the source chroma; do not infer ownership from brightness.
    floor = amplitude.point(lambda v:max(4,round(v/8)))
    return ImageChops.subtract(_intersection(*axes),floor).point(lambda v:min(255,v*32))


def _connected(seed, signal, radius):
    reached = _intersection(seed, signal)
    for _ in range(radius):
        near = reached.filter(ImageFilter.BoxBlur(1)).point(lambda x: 255 if x else 0)
        grown = _intersection(near, signal)
        if not ImageChops.difference(grown, reached).getbbox():
            break
        reached = grown
    return reached


def _agree(first, second, core, radius):
    # Reject a coherent piece seen by just one independent request, in EITHER
    # direction. A big changed body must not hide a missed cuff or changed accessory.
    expected = _intersection(core.point(lambda x: 255 if x >= 24 else 0),
                             first.point(lambda x: 255 if x >= 112 else 0))
    confirmed = second.point(lambda x: 255 if x >= 50 else 0).filter(ImageFilter.MaxFilter(2*radius+1))
    missing = ImageChops.subtract(expected, confirmed)
    # Keep thin coherent disagreements, but don't add together isolated noise
    # from a redrawn texture. Bound the sparse component walk on hostile inputs.
    count = missing.histogram()[255]
    limit = max(5,min(40,round(min(core.size)*.035)))
    if count < limit:
        return
    if count > max(1024,min(65536,core.width*core.height//180)):
        raise ValueError(_UNCERTAIN)
    points = set()
    for run in re.finditer(b"\xff+",missing.tobytes()):
        points.update(range(run.start(),run.end()))
    width = core.width
    while points:
        stack = [points.pop()]
        size = 0
        while stack:
            p = stack.pop()
            size += 1
            if size >= limit:
                raise ValueError(_UNCERTAIN)
            for dx in range(-min(1,p%width),min(1,width-1-p%width)+1):
                for dy in (-width,0,width):
                    n = p + dx + dy
                    if n in points:
                        points.remove(n)
                        stack.append(n)


def recolor_instance(base, candidate, witness, point, spec):
    src, dst, _ = spec
    _, key = contrast_key(spec)
    if witness.getchannel("A").getextrema() != (255, 255):
        raise ValueError(_UNCERTAIN)
    h,s,v = base.convert("RGB").convert("HSV").split()
    ph,ps,pv = candidate.convert("RGB").convert("HSV").split()
    wh,ws,_ = witness.convert("RGB").convert("HSV").split()
    pigment = _intersection(_affinity(h,src,9,24), s.point(lambda x:min(255,max(0,(x-18)*7))),
                            base.getchannel("A").point(lambda x:255 if x else 0))
    key_shift = _towards(h,wh,key)
    membership = _intersection(pigment, _affinity(wh,key,20,51),
                               key_shift.point(lambda x:min(255,max(0,(x-18)*10))),
                               ws.point(lambda x:min(255,max(0,(x-22)*5))))
    observed = _intersection(_affinity(ph,dst,13,24), _towards(h,ph,dst).point(lambda x:min(255,max(0,(x-2)*70))),
                             ps.point(lambda x:min(255,max(0,(x-25)*8))))
    # Reject before refining edges: the pin must be on the requested material
    # in both photographs. An unchanged or wrongly coloured witness is not a mask.
    if membership.getpixel(point) < 128 or observed.crop((max(0,point[0]-2),max(0,point[1]-2),
            min(base.width,point[0]+3),min(base.height,point[1]+3))).getextrema()[1] < 150:
        raise ValueError(_UNCERTAIN)
    radius = max(1,min(4,round(min(base.size)/260)))
    # Recover occluded fringes using the original's pigment. Only nearby pixels
    # with local proposal support AND movement toward the witness colour can join.
    nearby = membership.filter(ImageFilter.BoxBlur(3)).point(lambda x:255 if x>=20 else 0)
    vicinity = membership.filter(ImageFilter.BoxBlur(16)).point(lambda x:255 if x>=8 else 0)
    same = _intersection(_affinity(h,src,5,15),s.point(lambda x:min(255,max(0,(x-38)*5))),pigment)
    reachable = _connected(nearby,_intersection(same.point(lambda x:255 if x>=90 else 0),vicinity),32)
    # Unobservable near-neutral shadows and hidden RGB are not editable pigment.
    r,g,b,_ = base.split()
    amplitude = ImageChops.subtract(v,ImageChops.darker(r,ImageChops.darker(g,b)))
    shadow = _intersection(v.point(lambda x:255 if x<=32 else 0),amplitude.point(lambda x:255 if x<=14 else 0))
    core = ImageChops.subtract(pigment,shadow)
    mixed = _intersection(reachable,same,_mixed_key_strength(base,witness,src,key,amplitude))
    coverage = ImageChops.subtract(ImageChops.lighter(membership,mixed),shadow)
    _agree(coverage,observed,core,radius)
    # The reverse check looks for an intentional, source-to-destination shift;
    # warm background texture fluctuating by a couple of hue units is not one.
    separation = _distance(src,dst)
    # Local pigment should shift too; exchanging the red and orange threads of
    # an unchanged weave during redraw does not make it an intended orange patch.
    local_before = base.convert("RGB").filter(ImageFilter.BoxBlur(2)).convert("HSV").getchannel(0)
    local_after = candidate.convert("RGB").filter(ImageFilter.BoxBlur(2)).convert("HSV").getchannel(0)
    local_shift = _towards(local_before,local_after,dst).point(lambda x:255 if x>=min(12,max(4,separation*.30)) else 0)
    opposite = _intersection(_affinity(h,dst,12,24),_affinity(ph,src,9,18),
                             _towards(ph,h,dst).point(lambda x:255 if x>=min(12,max(4,separation*.30)) else 0))
    # A background of a different colour can dilute a genuine thin stripe.
    # Discount local cancellation only when nearby pixels actually change back.
    exchange = opposite.filter(ImageFilter.BoxBlur(2)).point(lambda x:0 if x>=12 else 255)
    deliberate = _intersection(observed,_affinity(ph,dst,max(5,separation*.35),max(10,separation*.65)),
                               _towards(h,ph,dst).point(lambda x:255 if x>=min(20,max(6,separation*.42)) else 0),
                               ImageChops.lighter(local_shift,exchange))
    _agree(deliberate,coverage,_intersection(core,_affinity(h,src,5,11)),radius)
    # Registration tolerance verifies an edge; it must never grant permission
    # to an exactly unchanged pixel or to isolated chroma noise on other objects.
    delta = ImageChops.difference(base.convert("RGB"),candidate.convert("RGB"))
    dr,dg,db = delta.split()
    movement = ImageChops.lighter(dr,ImageChops.lighter(dg,db)).point(lambda x:min(255,x*36))
    solid = membership.filter(ImageFilter.BoxBlur(3)).point(lambda x:255 if x>=60 else 0)
    coverage = _intersection(coverage,movement,solid.filter(ImageFilter.MaxFilter(11)))
    _agree(membership,coverage,core,1)
    samples = _intersection(coverage,observed).point(lambda x:255 if x>=180 else 0)
    if not samples.getbbox():
        raise ValueError(_UNCERTAIN)
    def center(plane, nominal):
        offset = plane.point(lambda x:128+max(-32,min(32,((x-nominal+128)%256)-128)))
        return int(ImageStat.Stat(offset,samples).median[0])-128
    target = dst + max(-9,min(9,center(ph,dst)))
    source = src + center(h,src)
    rotated = h.point(lambda x:(target+max(-7,min(7,((x-source+128)%256)-128)))%256)
    coloured = Image.merge("HSV",(rotated,_tone(s,ps,samples),_tone(v,pv,samples))).convert("RGB").convert("RGBA")
    coloured.putalpha(base.getchannel("A"))
    return Image.composite(coloured,base,coverage)
