"""Source-guided edge recovery for explicit, appearance-only object recolours."""
import math
import re
from statistics import median

from PIL import ImageChops, ImageDraw, ImageFilter, ImageOps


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
    if any(not re.fullmatch(r"(?:keep\b|preserve\b|保留|保持|維持|维持).+|.+(?:unchanged|不變|不变)", s, re.I) for s in rest):
        return False
    if re.search(r"\b(?:and|then|add|draw|replace|move|resize|enlarge|shrink|remove|pattern|gradient)\b|然後|然后|並|并|加上|加入|移動|移动|放大|縮小|缩小|漸層|渐变", first, re.I):
        return False
    colors = r"red|redder|orange|yellow|green|greener|blue|bluer|teal|cyan|purple|pink|brown|white|black|gr[ae]y|magenta"
    return bool(re.fullmatch(rf"(?:recolou?r|turn|make|change|paint)\s+.+\b(?:{colors})", first, re.I)
                or re.fullmatch(r".*(?:改成|改為|改为|改做|變成|变成|轉成|转成|染成|塗成|涂成).*[紅红橙黃黄綠绿青藍蓝紫粉啡棕黑白灰]色?", first))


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


def refine_contour(base, proposed, point, permission, accepted):
    """Return an adjusted mask and a corrected RGB tile; never mutate provider inputs."""
    bounds = permission.getbbox()
    radius = max(2,min(8,round(min(base.size)*.006)))
    anchor_rgb = base.getpixel(point)[:3]
    edited_rgb = proposed.getpixel(point)[:3]
    anchor, goal = _chroma(anchor_rgb), _chroma(edited_rgb)
    direction = _delta(goal,anchor)
    if not bounds or (bounds[2]-bounds[0])*(bounds[3]-bounds[1])>1_000_000 or _dot(direction,direction)<24**2:
        return accepted, None
    box = (max(0,bounds[0]-4*radius), max(0,bounds[1]-4*radius),
           min(base.width,bounds[2]+4*radius), min(base.height,bounds[3]+4*radius))
    mask = permission.crop(box)
    outside = ImageOps.expand(mask,border=1,fill=0)
    ImageDraw.floodfill(outside,(0,0),128)
    holes = outside.crop((1,1,mask.width+1,mask.height+1)).point(lambda v:255 if v==0 else 0)
    band = ImageChops.subtract(mask.filter(ImageFilter.MaxFilter(2*radius+1)),mask.filter(ImageFilter.MinFilter(2*radius+1)))
    band = ImageChops.subtract(band,holes).load()
    field = mask.filter(ImageFilter.GaussianBlur(radius)).load()
    original = base.crop(box).convert("RGB").load()
    candidate = proposed.crop(box).convert("RGB")
    after = candidate.load()
    tile = candidate.copy()
    colours = tile.load()
    mask_px = mask.load()
    revised = accepted.crop(box)
    keep = revised.load()
    for y in range(1,mask.height-1):
        for x in range(1,mask.width-1):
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
    result = accepted.copy()
    result.paste(revised,box)
    return result, (box,tile)
