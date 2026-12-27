"""Source-guided edge recovery for explicit, appearance-only object recolours."""
import math
import re
from statistics import median

from PIL import ImageChops, ImageDraw, ImageFilter, ImageOps, ImageStat


def is_recolor_only(text):
    """An unrecognised or compound request keeps the normal edit compositor."""
    clauses = [s.strip() for s in re.split(r"[.,;，。；\n]", text) if s.strip()]
    if not clauses:
        return False
    first, *rest = clauses
    # Scope includes the WHOLE request, not just the opening colour instruction.
    # Explicit changes to coverage, geometry or content belong to the provider.
    if re.search(r"\b(?:alpha|opacity|opaque|transparent|translucent|transparency|see-through|"
                 r"move|resize|reshape|rotate|enlarge|shrink|remove|erase|delete|replace|add|draw|insert|"
                 r"grow|stretch|bigger|larger|smaller|thinner|thicker|double|halve|also|instead)\b"
                 r"|透明|透光|不透|移動|移动|旋轉|旋转|變形|变形|移除|去掉|刪除|删除|加入|加上|"
                 r"新增|放大|縮小|缩小|換成|换成|[變变][大小高矮闊宽寬窄長长短厚薄]|"
                 r"再|之後|之后|[後后](?:把|將|将|改|轉|转|變|变)|然後|然后|同時|同时",text,re.I):
        return False
    for index, clause in enumerate(rest):
        if re.fullmatch(r"(?:keep\b|preserve\b|保留|保持|維持|维持).+|.+(?:unchanged|不變|不变)", clause, re.I):
            continue
        # A list of preserved details may contain commas.
        if (not index or not re.match(r"(?:keep|preserve)\b", rest[0], re.I)
                or not re.fullmatch(r"(?:and )?(?:[\w-]+ ){0,4}[\w-]+", clause)
                or re.search(r"\b(?:repaint|paint|change|alter|colour|color|make|turn|recolou?r|adjust|shift)\b", clause, re.I)):
            return False
    if re.search(r"\b(?:and|then|add|draw|replace|move|resize|enlarge|shrink|remove|pattern|gradient)\b|然後|然后|並|并|加上|加入|移動|移动|放大|縮小|缩小|漸層|渐变", first, re.I):
        return False
    colors = r"red|redder|orange|yellow|green|greener|blue|bluer|teal|cyan|purple|pink|brown|white|black|gr[ae]y|magenta"
    return bool(re.fullmatch(rf"(?:recolou?r|turn|make|change|(?:re)?paint)\s+.+\b(?:{colors})", first, re.I)
                or re.fullmatch(r".*(?:改成|改為|改为|改做|變成|变成|轉成|转成|染成|塗成|涂成).*[紅红橙黃黄綠绿青藍蓝紫粉啡棕黑白灰]色?", first))


def paired_recolor(text, base, proposal, anchor, other):
    """A seam can split an explicitly requested pair. Never bridge the seam."""
    clauses = [s.strip() for s in re.split(r"[.;。；\n]", text) if s.strip()]
    if not clauses or any(not re.match(r"(?:preserve\b|keep\b|leave\b.+\buntouched$|保留|保持|維持|维持)", c, re.I)
                          for c in clauses[1:]):
        return False
    first = clauses[0]
    exclusions = " ".join(clauses[1:])
    if re.search(r"\b(?:one|both|left|right|upper|lower|top|bottom|first|second|half|panel|door|side)\b"
                 r"|其中|一[扇塊块個个面片隻只]|[左右上下](?:方|邊|边|面|側|侧|半)|門板|门板", exclusions, re.I):
        return False
    if not re.search(r"\b(?:both|double|pair of)\s+\w+|兩[扇塊块個个邊边面片隻只]|两[扇塊块個个邊边面片隻只]|雙[門门扇]|双[門门扇]", first, re.I):
        return False
    if re.search(r"\b(?:only one|one of|except|exclude|width|height|size)\b|其中|除外|只改|只換|只换", first, re.I):
        return False
    command = re.sub(r"^repaint\b", "paint", first, flags=re.I)
    if not is_recolor_only(re.sub(r"\bdouble\b", "paired", command, flags=re.I)):
        return False

    a, b = anchor.getbbox(), other.getbbox()
    widths = [box[2]-box[0] for box in (a, b)]
    heights = [box[3]-box[1] for box in (a, b)]
    if any(min(dims) < max(10, max(dims)*.85) for dims in (widths, heights)):
        return False
    gap = max(1, min(6, round(min(*widths, *heights) * .065)))
    if not any(0 <= max(a[i], b[i])-min(a[i+2], b[i+2]) <= gap
               and abs(a[1-i]-b[1-i]) <= gap and abs(a[3-i]-b[3-i]) <= gap for i in (0, 1)):
        return False
    medians = []
    for mask, box in ((anchor, a), (other, b)):
        local = mask.crop(box)
        if local.histogram()[255] < local.width * local.height * .7 or local.width * local.height > 1_000_000:
            return False
        if mask is other:
            top = local.crop((0, 0, local.width, 1)).getbbox()
            connected = local.copy()
            ImageDraw.floodfill(connected, (top[0], 0), 0)
            if connected.getbbox():
                return False
        medians.append([ImageStat.Stat(im.crop(box), local).median[:3] for im in (base, proposal)])
    for before, after in medians:
        if max(abs(v-u) for u, v in zip(before, after)) < 48:
            return False
    return all(max(abs(x-y) for x, y in zip(u, v)) <= 24 for u, v in zip(*medians))


def _chroma(pixel):
    mean = sum(pixel[:3]) / 3
    return tuple(v-mean for v in pixel[:3])


def _delta(a, b):
    return tuple(x-y for x,y in zip(a,b))


def _dot(a, b):
    return sum(x*y for x,y in zip(a,b))


def _aligned(a, b, cosine):
    return _dot(a,b) > cosine * math.sqrt(_dot(a,a) * _dot(b,b))


def _saturation(rgb):
    return (max(rgb)-min(rgb)) / max(1,max(rgb))


def _normalized_chroma(rgb):
    total = max(1,sum(rgb))
    return tuple(v/total for v in _chroma(rgb))


def _exposed_background(x, y, source, mask, radius):
    """Look through a narrow gap without leaping across an original colour edge."""
    pixel = source[x,y]
    for dx,dy in ((1,0),(-1,0),(0,1),(0,-1),(1,1),(-1,1),(1,-1),(-1,-1)):
        for step in range(1,3*radius+3):
            bx,by = x+step*dx, y+step*dy
            if not (0 <= bx < mask.width and 0 <= by < mask.height):
                break
            if max(abs(a-b) for a,b in zip(pixel,source[bx,by])) > 4:
                break
            if not mask.getpixel((bx,by)):
                return True
    return False


def _edge_colour(pixel, candidate, samples, anchor, direction):
    """Fit local foreground coverage against the actual source, not a blurred matte."""
    source_chroma = _chroma(pixel)
    observed = _delta(_chroma(candidate),source_chroma)
    estimates = []
    background_votes = 0
    for foreground, background, edited in samples:
        if max(map(abs,_delta(pixel,background))) <= 4 and max(map(abs,_delta(pixel,foreground))) >= 30:
            background_votes += 1
            continue
        if _dot(observed,observed) < 8**2 or not _aligned(observed,direction,.7):
            continue
        fg, bg = _chroma(foreground), _chroma(background)
        # A similarly coloured, saturated neighbour is ambiguous, unlike warm grey in shadow.
        if _saturation(background) > .5*_saturation(foreground) and max(background)-min(background)>16:
            if _aligned(bg,anchor,.65) or not _aligned(fg,anchor,.97) or not _aligned(source_chroma,anchor,.965):
                continue
        elif not _aligned(fg,anchor,.82) or not _aligned(source_chroma,anchor,.76):
            continue
        axis, signal = _delta(fg,bg), _delta(source_chroma,bg)
        shift = _delta(_chroma(edited),fg)
        power = _dot(axis,axis)
        if power < 30**2 or not _aligned(direction,shift,.72) or _dot(shift,shift)<24**2:
            continue
        coverage = _dot(signal,axis)/power
        if not .15 <= coverage <= 1.65 or max(abs(s-coverage*v) for s,v in zip(signal,axis)) > max(9,.20*math.sqrt(power)):
            continue
        if _dot(signal,signal)<14**2 or _dot(observed,shift)<.20*min(1,coverage)*_dot(shift,shift):
            continue
        estimates.append(tuple(s+min(1.1,coverage)*(a-f) for s,a,f in zip(pixel,edited,foreground)))
    if len(estimates)>=2:
        return tuple(max(0,min(255,round(median(channel)))) for channel in zip(*estimates)), False
    return None, background_votes>=2 and not estimates


def _soft_recolor(tone, point, mask, holes, original, after, anchor, direction):
    """Follow an actual broad gradient, never a uniform or merely aliased mask."""
    if tone is None or _dot(anchor, anchor) < 24**2:
        return None
    hist = tone.histogram(mask)
    area = sum(hist)
    if not area or sum(hist[128:220]) < area * .17 or sum(hist[239:]) < area * .16:
        return None
    connected = tone.point(lambda v: 255 if v >= 7 else 0)
    ImageDraw.floodfill(connected, point, 128)
    connected = connected.point(lambda v: 255 if v == 128 else 0)
    fringe = ImageChops.subtract(connected, mask)
    # A bridge into another component or an oversized halo is ambiguous.
    if fringe.histogram()[255] > area * 1.65 or sum(tone.histogram(fringe)[128:]):
        return None
    result = mask.copy()
    output = result.load()
    tones = tone.load()
    center_light = sum(original[point])
    valid = ImageChops.subtract(connected, holes).load()
    rim = ImageChops.subtract(mask, mask.filter(ImageFilter.MinFilter(3))).load()
    front = []
    for y in range(mask.height):
        for x in range(mask.width):
            if not valid[x,y] or tones[x,y] >= 225:
                continue
            # Hue alone cannot separate a dark contour from a light patch
            # of similar pigment. Stop at strong source lightness changes.
            if abs(sum(original[x,y])-center_light) > 3*56:
                output[x,y] = 0
                continue
            src = _chroma(original[x,y])
            change = _delta(_chroma(after[x,y]), src)
            # Reject unrelated detail and lighting changes even at an inner
            # edge. The proposal already contains the falloff of the colour.
            if (_dot(src,src) < 8**2 or not _aligned(src,anchor,.8) or not _aligned(change,direction,.82)
                    or _dot(change,change) < 6**2):
                output[x,y] = 0
                continue
            weight = min(1., (tones[x,y]-7)/50)
            output[x,y] = round(255 * weight*weight*(3-2*weight))
            if rim[x,y]:
                front.append((x,y))
    # Only follow a continuous, fading colour from the accepted edge.
    # Never cross a gap or climb back up a second, similarly coloured lobe.
    allowed = ImageChops.multiply(mask, result)
    reached = allowed.load()
    while front:
        x, y = front.pop()
        for u,v in ((x-1,y), (x+1,y), (x,y-1), (x,y+1)):
            if (0 <= u < mask.width and 0 <= v < mask.height and output[u,v] and not reached[u,v]
                    and tones[u,v] < 128 and tones[u,v] <= tones[x,y]):
                reached[u,v] = output[u,v]
                front.append((u,v))
    return allowed


def refine_contour(base, proposed, point, permission, accepted, *, paired=False, tone=None):
    """Return an adjusted mask and a corrected RGB tile; never mutate provider inputs."""
    bounds = permission.getbbox()
    radius = max(2,min(8,round(min(base.size)*.006)))
    anchor_rgb = base.getpixel(point)[:3]
    edited_rgb = proposed.getpixel(point)[:3]
    anchor, goal = _chroma(anchor_rgb), _chroma(edited_rgb)
    direction = _delta(goal,anchor)
    if not bounds or (bounds[2]-bounds[0])*(bounds[3]-bounds[1])>1_000_000 or _dot(direction,direction)<24**2:
        return accepted, None
    pad = 4 * radius
    if tone is not None:
        pad = max(pad, min(64, round(.24 * min(bounds[2]-bounds[0], bounds[3]-bounds[1]))))
    box = (max(0,bounds[0]-pad), max(0,bounds[1]-pad),
           min(base.width,bounds[2]+pad), min(base.height,bounds[3]+pad))
    mask = permission.crop(box)
    outside = ImageOps.expand(mask,border=1,fill=0)
    ImageDraw.floodfill(outside,(0,0),128)
    holes = outside.crop((1,1,mask.width+1,mask.height+1)).point(lambda v:255 if v==0 else 0)
    band = ImageChops.subtract(mask.filter(ImageFilter.MaxFilter(2*radius+1)),mask.filter(ImageFilter.MinFilter(2*radius+1)))
    # For a verified pair, the separator and inset controls may be padded
    # by the generated matte. Require matching pigment on BOTH images before
    # admitting even a narrow strip along either side of the separator.
    seam = None
    if paired and _saturation(anchor_rgb) > .45 and _saturation(edited_rgb) > .45:
        narrow = ImageChops.subtract(mask.filter(ImageFilter.MaxFilter(5)), mask)
        seam = ImageChops.subtract(narrow, holes).load()
    band = ImageChops.subtract(band,holes).load()
    field = mask.filter(ImageFilter.GaussianBlur(radius)).load()
    original = base.crop(box).convert("RGB").load()
    candidate = proposed.crop(box).convert("RGB")
    after = candidate.load()
    if not paired and tone is not None:
        local = _soft_recolor(tone.crop(box), (point[0]-box[0], point[1]-box[1]),
                              mask, holes, original, after, anchor, direction)
        if local is not None:
            blended = accepted.copy()
            blended.paste(local, box)
            return blended, None
    tile = candidate.copy()
    colours = tile.load()
    mask_px = mask.load()
    revised = accepted.crop(box)
    keep = revised.load()
    for y in range(1,mask.height-1):
        for x in range(1,mask.width-1):
            if seam is not None and seam[x,y] and bounds[0] <= x+box[0] < bounds[2] and bounds[1] <= y+box[1] < bounds[3]:
                src, dst = original[x,y], after[x,y]
                if (_saturation(src) >= _saturation(anchor_rgb)*.82 and _saturation(dst) >= _saturation(edited_rgb)*.82
                        and _aligned(_chroma(src), anchor, .99) and _aligned(_chroma(dst), goal, .99)
                        and _aligned(_delta(_chroma(dst), _chroma(src)), direction, .95)):
                    keep[x,y] = 255
                # Never let the generic exterior estimator fill an excluded
                # part inside a validated pair without this colour evidence.
                continue
            if not band[x,y]:
                continue
            gx,gy = field[x+1,y]-field[x-1,y], field[x,y+1]-field[x,y-1]
            length = math.hypot(gx,gy)
            if length<2:
                continue
            nx,ny = gx/length, gy/length
            samples = []
            for tangent in (-.55,0,.55):
                dx,dy = nx-ny*tangent, ny+nx*tangent
                fx,fy = round(x+2*radius*dx), round(y+2*radius*dy)
                bx,by = round(x-2*radius*dx), round(y-2*radius*dy)
                if (0 <= min(bx,fx) <= max(bx,fx) < mask.width and 0 <= min(by,fy) <= max(by,fy) < mask.height
                        and mask_px[fx,fy] and not mask_px[bx,by]):
                    samples.append((original[fx,fy],original[bx,by],after[fx,fy]))
            colour, background = _edge_colour(original[x,y],after[x,y],samples,anchor,direction)
            if background:
                keep[x,y] = 0
            elif colour is not None and not keep[x,y]:
                colours[x,y] = colour
                keep[x,y] = 255

    if _dot(anchor,anchor)>30**2 and _dot(goal,goal)>30**2:
        large_turn = not _aligned(anchor,goal,.60)
        reference = _delta(_normalized_chroma(edited_rgb),_normalized_chroma(anchor_rgb))
        min_shift = .5*_dot(reference,reference)
        gap_limit = .40*_saturation(anchor_rgb)
        for y in range(mask.height):
            for x in range(mask.width):
                if not mask_px[x,y] or not keep[x,y]:
                    continue
                src, dst = original[x,y], after[x,y]
                if field[x,y]<254 and _saturation(src)<gap_limit and _exposed_background(x,y,original,mask,radius):
                    keep[x,y] = 0
                    continue
                shift = _delta(dst,src)
                if max(shift)-min(shift)<=4:
                    keep[x,y] = 0
                elif (large_turn and max(src)-min(src)>=26 and max(dst)-min(dst)>=26
                      and _aligned(_chroma(src),_chroma(dst),.90)
                      and _dot(reference,_delta(_normalized_chroma(dst),_normalized_chroma(src)))<min_shift):
                    keep[x,y] = 0
    if tone is not None and _dot(anchor,anchor) < 20**2 and _dot(goal,goal) > 40**2:
        # A bright neutral object has no useful hue for the foreground fit.
        # Antialias inward only where a real coverage transition is present.
        levels = tone.crop(box)
        if sum(levels.histogram()[32:224]) > min(mask.size) * .4:
            smooth = revised.filter(ImageFilter.GaussianBlur(.72))
            for y in range(mask.height):
                for x in range(mask.width):
                    if not band[x,y] or not mask_px[x,y]:
                        continue
                    if keep[x,y] or (_aligned(_chroma(after[x,y]), goal, .98)
                                     and _saturation(after[x,y]) > .55 * _saturation(edited_rgb)
                                     and _saturation(original[x,y]) < .1):
                        keep[x,y] = smooth.getpixel((x,y))
    result = accepted.copy()
    result.paste(revised,box)
    return result, (box,tile)
