"""Read explicit capability statements in an already attributed source quote."""

import re
from typing import Literal

CapabilityState = Literal["supported", "unsupported", "unknown"]

# Match phrases describing inputs and actions before nearby generic terms.
TERMS = re.compile(
    r"(?P<vision>\b(?:vision(?![ -]+(?:models?|benchmarks?|generation|outputs?)\b)|image[ -]+"
    r"(?:inputs?|understanding|recognition)|visual inputs?|images? as (?:an? )?inputs?|"
    r"(?:accept|analy[sz]e|understand|process)(?:s|es)? images)\b|"
    r"视觉(?:输入|理解)?|看图|图像(?:输入|理解)|"
    r"图片(?:输入|理解)|(?:接收|理解|分析)(?:图像|图片)|(?:图像|图片)(?=能力|[，、。；和或及与]|$))"
    r"|(?P<tools>\b(?:(?:tool|function)[ _-]+(?:calling|calls?|use)|"
    r"call(?:s)? (?:tools|functions)|use(?:s)? tools|tools?)\b|"
    r"工具调用|函数调用|工具使用|调用(?:外部)?(?:工具|函数))"
    r"|(?P<web>\b(?:(?:web|internet)[ _-]+(?:search|browsing|access)|"
    r"(?:browse|search|access)(?:s|es)? (?:the )?(?:web|internet)|access to the internet)\b|"
    r"联网(?:搜索|检索)?|网页(?:检索|搜索|浏览)|访问(?:互联网|网络))"
    r"|(?P<structured_output>\b(?:structured[ _-]+(?:json )?outputs?|strict json(?: outputs?)?|"
    r"json[ _-]+(?:schema|mode|outputs?))\b|结构化输出|严格\s*json|json\s*(?:模式|输出))"
    r"|(?P<long_context>\blong[ -]+context(?:[ -]+windows?)?\b|长上下文(?:窗口)?)"
    r"|(?P<frontend>\b(?:front[ -]?end|webdev|web development)\b|前端|网页开发)"
    r"|(?P<coding>\b(?:coding|code(?: generation)?|programming|software)\b|编程|代码)"
    r"|(?P<math>\b(?:math(?:ematics)?|mathematical reasoning)\b|数学)"
    r"|(?P<reasoning>\breasoning\b|推理)"
    r"|(?P<knowledge>\b(?:knowledge|question answering)\b|知识|问答)"
    r"|(?P<text>\b(?:writing|language|chat|text generation)\b|写作|语言|对话)"
    r"|(?P<chinese>\bchinese(?:[ -]language)?\b|中文)"
    r"|\bimage[ -]+(?:generation|outputs?)\b|(?:图片|图像)生成"
)
EXPLICIT = {"vision", "tools", "web", "structured_output", "long_context"}
CLAUSE = re.compile(
    r"(?<=[.!?])\s+|(?<=[。！？])|[;；\r\n]+|\b(?:but|however|whereas|although)\b|但是?|"
    r"不过|然而|却|而(?=不)"
)
CONJUNCTION = re.compile(
    r"(?:\s*(?:[,，、/&]|\band\b|\bor\b|\bnor\b|\bas well as\b|"
    r"和|及|以及|与|或(?:者)?|并(?:且)?|而且|还))*\s*"
)

UNCERTAIN = (
    re.compile(
        r"(?:\b(?:may|might|could|would|whether|possibly|perhaps|planned|expected|unconfirmed)\b|"
        r"\b(?:no (?:known |clear )?(?:information|evidence|confirmation|guarantee)|"
        r"no known support|"
        r"cannot guarantee|can't guarantee|does not guarantee|not necessarily|not sure|unclear|"
        r"unknown|undocumented|unverified|unreported|not confirmed|not verified|"
        r"not (?:yet )?(?:documented|mentioned|tested)|plans? (?:to|on)|not unsupported)\b)"
        r"(?:[\w '\-]){0,65}$|"
        r"(?:尚未(?:确认|公布|说明|测试|验证)|(?:未|没有)(?:提及|披露|说明|确认|验证)|"
        r"并非不|不是不|未明确|无法确认|未证实|不确定|不清楚|有待|可能|是否|预计|计划|"
        r"暂无[^,，]{0,8}(?:资料|信息|证据))[^,，]{0,16}$"
    ),
    re.compile(
        r"^\s*[:：=（(]?\s*(?:support\s+)?(?:(?:is|are|was|were)\s+)?(?:still\s+)?(?:"
        r"(?:may|might|could|would)\b|(?:planned|unknown|undocumented|unclear|unconfirmed|unverified|"
        r"coming soon|in development|"
        r"not (?:yet )?(?:documented|mentioned|confirmed|verified|tested)|"
        r"not (?:yet )?(?:enabled|available|supported) by default|not unsupported|"
        r"if (?:it (?:is|becomes) )?(?:available|enabled|supported))\b|"
        r"尚未(?:确认|公布|说明|测试|验证)|(?:未|没有)(?:提及|披露|说明|确认|验证)|不确定|"
        r"不清楚|有待|可能|预计|计划|默认(?:未启用|关闭|不支持))"
    ),
)

NEGATIVE = (
    re.compile(
        r"\b(?:(?:not|never|cannot|can't|unable to|not able to|no longer|fails? to|stopped)"
        r"(?:\s+(?:currently|yet|officially|natively|directly|still))*"
        r"(?:\s+(?:support(?:s|ed|ing)?|offer(?:s|ed|ing)?|use[sd]?|enables?|"
        r"provides?|includes?|allows?|access|handle|accept|have|comes? with))?"
        r"(?:\s+support)?|"
        r"(?:does|do|did|is|are|has|have)n't(?:\s+(?:currently|yet|officially|natively|directly))*"
        r"(?:\s+(?:support(?:s|ed|ing)?|offer(?:s|ed|ing)?|have|provide|use|accept|allow))?"
        r"(?:\s+support)?|no(?:\s+(?:support|availability|access|ability)(?:\s+exists)?"
        r"(?:\s+(?:for|to))?)?|without(?:\s+support(?:\s+for)?)?|neither|"
        r"lack(?:s|ing)?(?:\s+of)?(?:\s+support(?:\s+for)?)?|unsupported|unavailable)"
        r"(?:\s+(?:for|on|any|a|the|native|built-in|direct|full|optional|experimental))*[\s:(]*$|"
        r"(?:不(?:再|能|会|可)?(?:支持|提供|启用|允许|包含|具备|使用)?|"
        r"暂不(?:支持|提供|开放)?|无法(?:支持|使用|启用|提供)?|尚未(?:支持|启用|开放)|"
        r"没有(?:支持|提供|开放|能力)?|未(?:支持|提供|启用|开放)|不具备|无|"
        r"(?:无法|未能|不允许)[^,，]{0,10}(?:使用|启用|支持))"
        r"\s*(?:原生|内置|直接|完整|使用|严格|任何(?:形式的)?)?\s*[：:]?\s*$"
    ),
    re.compile(
        r"^\s*[:：=（(]?\s*(?:(?:support\s+)?(?:is|are|was|were|remains?)\s+)?(?:still\s+)?"
        r"(?:(?:not|never|no longer)\s+(?:(?:yet|currently|directly|natively)\s+)*"
        r"(?:available|enabled|offered|provided|included|supported|implemented)|"
        r"(?:isn't|aren't|wasn't|weren't)\s+(?:(?:yet|currently)\s+)*"
        r"(?:available|enabled|offered|supported|implemented)|unsupported|unavailable|disabled|"
        r"(?:cannot|can't) be (?:used|enabled)|"
        r"(?:support\s*[:=]\s*)?(?:no|false)(?=\s*(?:[.!?;,)]|$)))\b|"
        r"^\s*[：:（(]?\s*(?:目前|当前|暂时?)?(?:均|都)?(?:不支持|不提供|暂不支持|尚未支持|❌|✗|"
        r"未支持|不可用|无法(?:使用|启用)|不再(?:支持|提供|可用))"
    ),
)

POSITIVE = (
    re.compile(
        r"\b(?:support(?:s|ed|ing)?|offer(?:s|ed)?|provides?|includes?|features?|enables?|has|"
        r"have|can|allows?|accepts?)\b(?:\s+(?:for|the|both|also|any|a|an|native|natively|built-in|"
        r"direct|directly|full|optional|experimental|multimodal|using|use))*[\s:(]*$|"
        r"(?:支持|提供|具备|启用|可(?:以|用)?|允许|带有)(?:原生|内置|直接|完整|使用)?\s*[：:]?\s*$"
    ),
    re.compile(
        r"^\s*[:：=（(]?\s*(?:(?:support\s+)?(?:is|are|comes?)\s+)?"
        r"(?:(?:now|currently|fully|natively|directly)\s+)*(?:supported|available|enabled|"
        r"built[ -]in|provided|included|(?:yes|true)(?=\s*(?:[.!?;,)]|$)))\b|"
        r"^\s*[：:（(]?\s*(?:现在|现已|已经|原生|完全)?(?:均|都)?(?:支持|可用|已启用|已开放)"
    ),
)
PAST = re.compile(r"\b(?:formerly|previously|used to|was|were)\b|以前|此前|过去|曾经|曾不")


def capability_state(quote: str, dimension: str) -> CapabilityState:
    """Resolve a single dimension. Conflicts and speculative claims remain unknown."""
    quote = quote.casefold().replace("’", "'").replace("`", "").replace("**", "")
    quote = re.sub(r"\bnot\s+(?:only|just|merely)\b|不(?:仅仅?|只|单)", "", quote)
    quote = re.sub(r"\bbut\s+also\b", "and", quote)
    states: set[CapabilityState] = set()
    for clause in CLAUSE.split(quote):
        if clause.rstrip().endswith(("?", "？")):
            continue
        terms = list(TERMS.finditer(clause))
        for i, term in enumerate(terms):
            if term.lastgroup != dimension:
                continue
            first = last = i
            while first and CONJUNCTION.fullmatch(
                clause[terms[first - 1].end() : terms[first].start()]
            ):
                first -= 1
            while last + 1 < len(terms) and CONJUNCTION.fullmatch(
                clause[terms[last].end() : terms[last + 1].start()]
            ):
                last += 1
            end = terms[last + 1].start() if last + 1 < len(terms) else len(clause)
            right = clause[terms[last].end() : end]
            left = clause[terms[first - 1].end() if first else 0 : terms[first].start()]
            if first < last:
                # In "支持工具调用，联网不支持" each claim has its own predicate.
                # In "工具调用，联网均不支持" the predicate is shared.
                separator = clause[terms[last - 1].end() : terms[last].start()].strip()
                cues = (UNCERTAIN, NEGATIVE, POSITIVE)
                if (
                    separator in (",", "，")
                    and any(before.search(left) for before, _ in cues)
                    and any(after.search(right) for _, after in cues)
                ):
                    if i == last:
                        left = ""
                    else:
                        right = ""
            if UNCERTAIN[0].search(left) or UNCERTAIN[1].search(right):
                continue
            if PAST.search(left) or PAST.match(right.lstrip()):
                continue
            if NEGATIVE[0].search(left) or NEGATIVE[1].search(right):
                states.add("unsupported")
            elif dimension not in EXPLICIT or POSITIVE[0].search(left) or POSITIVE[1].search(right):
                states.add("supported")
    return states.pop() if len(states) == 1 else "unknown"
